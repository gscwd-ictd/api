import { getEmployeeSeparation } from '../../../core/utils/employee-separation.util';
import { assertNotSeparated } from '../../../core/utils/employee-separation.util';
import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { CreateLeaveApplicationDto, LeaveApplicationDates, LeaveBenefits, UpdateLeaveApplicationDto } from '@gscwd-api/models';
import { ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { LeaveApplication } from '@gscwd-api/models';
import {
  HrmoLeaveApplicationListItem,
  LeaveApplicationStatus,
  LeaveApplicationType,
  LeaveDayStatus,
  LeaveLedger,
  MonetizationType,
  SickLeaveDetails,
  StudyLeaveDetails,
  VacationLeaveDetails,
} from '@gscwd-api/utils';
import { RpcException } from '@nestjs/microservices';
import { Between, DataSource, EntityManager, MoreThanOrEqual, Not } from 'typeorm';
import { MicroserviceClient } from '@gscwd-api/microservices';
import { isArray } from 'class-validator';
import { LeaveApplicationDatesService } from '../../leave-application-dates/core/leave-application-dates.service';
import dayjs = require('dayjs');
import { EmployeesService } from '../../../../employees/core/employees.service';
import { LeaveMonetizationService } from '../../leave-monetization/core/leave-monetization.service';

@Injectable()
export class LeaveApplicationService extends CrudHelper<LeaveApplication> {
  constructor(
    private readonly crudService: CrudService<LeaveApplication>,
    private readonly dataSource: DataSource,
    private readonly client: MicroserviceClient,
    private readonly leaveApplicationDatesService: LeaveApplicationDatesService,
    private readonly employeesService: EmployeesService,
    private readonly leaveMonetizationService: LeaveMonetizationService
  ) {
    super(crudService);
  }
  /**
   * Separation of the employee (latest NOSI/NOSA 'inactive' in effect today), the nature of appointment and whether
   * a Terminal Leave was already filed (any status except cancelled).
   */
  /**
   * Late-filing check for HR: the employee's return to work is the first day after the last leave date with a time
   * log in the DTR. Filing on or before that day is on time; otherwise the days worked between the return and the
   * filing are counted (DTR days with a time log).
   */
  async getFilingCheck(leaveApplicationId: string) {
    const hrms = process.env.HRMS_DB_NAME;
    const [la] = (await this.dataSource.query(
      `SELECT la.employee_id_fk employeeId, DATE_FORMAT(la.date_of_filing, '%Y-%m-%d') dateOfFiling, la.is_late_filing isLateFiling,
              (SELECT e.company_id FROM ${hrms}employees e WHERE e._id = la.employee_id_fk) companyId,
              (SELECT DATE_FORMAT(MIN(d.leave_date), '%Y-%m-%d') FROM leave_application_dates d WHERE d.leave_application_id_fk = la.leave_application_id) firstLeaveDate,
              (SELECT DATE_FORMAT(MAX(d.leave_date), '%Y-%m-%d') FROM leave_application_dates d WHERE d.leave_application_id_fk = la.leave_application_id) lastLeaveDate
         FROM leave_application la WHERE la.leave_application_id = ?;`,
      [leaveApplicationId]
    )) as { employeeId: string; dateOfFiling: string; isLateFiling: number; companyId: string; firstLeaveDate: string; lastLeaveDate: string }[];
    if (!la) throw new NotFoundException('Leave application not found.');
    const base = { dateOfFiling: la.dateOfFiling, firstLeaveDate: la.firstLeaveDate, lastLeaveDate: la.lastLeaveDate, markedLateFiling: !!la.isLateFiling };
    if (!la.lastLeaveDate) return { ...base, result: 'no_dates', returnDate: null, workedDaysBeforeFiling: 0 };
    if (la.dateOfFiling <= la.lastLeaveDate) return { ...base, result: 'filed_before_or_during_leave', returnDate: null, workedDaysBeforeFiling: 0 };

    const [ret] = (await this.dataSource.query(
      `SELECT DATE_FORMAT(MIN(dtr_date), '%Y-%m-%d') returnDate FROM daily_time_record
        WHERE company_id_fk = ? AND dtr_date > ? AND deleted_at IS NULL
          AND (time_in IS NOT NULL OR lunch_out IS NOT NULL OR lunch_in IS NOT NULL OR time_out IS NOT NULL);`,
      [la.companyId, la.lastLeaveDate]
    )) as { returnDate: string | null }[];
    const returnDate = ret?.returnDate ?? null;
    if (!returnDate) return { ...base, result: 'no_return_found', returnDate: null, workedDaysBeforeFiling: 0 };
    if (la.dateOfFiling < returnDate) return { ...base, result: 'filed_before_return', returnDate, workedDaysBeforeFiling: 0 };
    if (la.dateOfFiling === returnDate) return { ...base, result: 'filed_on_return', returnDate, workedDaysBeforeFiling: 0 };

    const [worked] = (await this.dataSource.query(
      `SELECT COUNT(DISTINCT dtr_date) days FROM daily_time_record
        WHERE company_id_fk = ? AND dtr_date >= ? AND dtr_date < ? AND deleted_at IS NULL
          AND (time_in IS NOT NULL OR lunch_out IS NOT NULL OR lunch_in IS NOT NULL OR time_out IS NOT NULL);`,
      [la.companyId, returnDate, la.dateOfFiling]
    )) as { days: number }[];
    return { ...base, result: 'filed_after_return', returnDate, workedDaysBeforeFiling: Number(worked?.days ?? 0) };
  }

  async getSeparationStatus(employeeId: string) {
    const separation = await getEmployeeSeparation((sql, params) => this.dataSource.query(sql, params), employeeId);
    const hrms = process.env.HRMS_DB_NAME;
    const [position] = (await this.dataSource.query(
      `SELECT nature_of_appointment natureOfAppointment FROM ${hrms}plantilla_positions WHERE employee_id_fk = ? LIMIT 1;`,
      [employeeId]
    )) as { natureOfAppointment: string }[];
    const [terminal] = (await this.dataSource.query(
      `SELECT la.status, DATE_FORMAT(la.date_of_filing, '%Y-%m-%d') dateOfFiling FROM leave_application la
         LEFT JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
        WHERE la.employee_id_fk = ? AND la.deleted_at IS NULL AND la.status <> 'cancelled'
          AND (la.is_terminal_leave = 1 OR lb.leave_name = 'Terminal Leave')
        ORDER BY la.date_of_filing DESC LIMIT 1;`,
      [employeeId]
    )) as { status: string; dateOfFiling: string }[];
    const nature = position?.natureOfAppointment ?? null;
    return {
      separated: separation !== null,
      effectivityDate: separation?.effectivityDate ?? null,
      reason: separation?.reason ?? null,
      natureOfAppointment: nature,
      canFileTerminalLeave: separation !== null && (nature === 'permanent' || nature === 'casual') && !terminal,
      terminalLeave: terminal ?? null,
    };
  }


  async createLeaveApplicationTransaction(transactionEntityManager: EntityManager, createLeaveApplicationDto: CreateLeaveApplicationDto) {
    const { leaveApplicationDates, ...rest } = createLeaveApplicationDto;
    const referenceNo = (await this.rawQuery(`SELECT generate_leave_application_reference_number() referenceNo;`))[0].referenceNo;
    return await this.crudService.transact<LeaveApplication>(transactionEntityManager).create({
      dto: { ...rest, referenceNo },
      onError: ({ error }) => {
        console.log('createLeaveApplicationTransaction', error);
        return new HttpException(error, HttpStatus.BAD_REQUEST, { cause: error as Error });
      },
    });
  }

  /** SPL days an employee may use per year (HR 2026-10-22). */
  static readonly SPL_DAYS_PER_YEAR = 3;

  /**
   * Filing rules checked before a leave application is saved:
   *  - Forced Leave / Wellness Leave: no new application after November 30 (their credits are forfeited
   *    one week later; the week is for approvals only).
   *  - Special Privilege Leave: at most 3 days per year (by leave date), not counting cancelled or
   *    disapproved dates and dates whose credit was added back (work suspension / cancellation). SPL does not carry
   *    over; last year's dates may be filed late until January 31 and count against last year's 3 days.
   */
  async validateLeaveFilingRules(employeeId: string, leaveBenefitsId: string, leaveDates: unknown, excludeLeaveApplicationId?: string) {
    if (!leaveBenefitsId) return;
    const benefit = (await this.rawQuery(`SELECT leave_name leaveName FROM leave_benefits WHERE leave_benefits_id = ?;`, [leaveBenefitsId]))[0] as
      | { leaveName: string }
      | undefined;
    if (!benefit) return;
    const { leaveName } = benefit;

    if (leaveName === 'Forced Leave' || leaveName === 'Wellness Leave') {
      const today = dayjs().format('YYYY-MM-DD');
      if (today > `${dayjs().year()}-11-30`)
        throw new ForbiddenException(`${leaveName} applications are closed after November 30. Unused credits will be forfeited.`);
    }

    if (leaveName === 'Special Privilege Leave' && isArray(leaveDates) && leaveDates.length > 0) {
      // SPL is non-cumulative (CSC MC No. 41 s. 1998, Rule XVI Sec. 21): each date is charged to its own year's 3 days
      // (checked below). Last year's dates can still be filed late upon return (e.g. an emergency on Dec 30),
      // but only until January 31.
      const thisYear = dayjs().year();
      const lateDeadline = `${thisYear}-01-31`;
      const splYears = new Set((leaveDates as Date[]).map((d) => dayjs(d).year()));
      if (splYears.size > 1)
        throw new ForbiddenException(
          `File ${thisYear - 1} and ${thisYear} Special Privilege Leave dates as separate applications.`
        );
      const prevYearDates = (leaveDates as Date[]).filter((d) => dayjs(d).year() === thisYear - 1);
      if (!excludeLeaveApplicationId && prevYearDates.length > 0) {
        // SPL (last year): December dates only, one application at a time
        if (prevYearDates.some((d) => dayjs(d).month() !== 11))
          throw new ForbiddenException(`Special Privilege Leave for ${thisYear - 1} can only be for December ${thisYear - 1} dates.`);
        const pending = await this.rawQuery(
          `SELECT COUNT(DISTINCT la.leave_application_id) cnt
             FROM leave_application la
            INNER JOIN leave_application_dates lad ON lad.leave_application_id_fk = la.leave_application_id
            INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
            WHERE la.employee_id_fk = ? AND lb.leave_name = 'Special Privilege Leave'
              AND YEAR(lad.leave_date) = ? AND la.status LIKE 'for %' AND la.status <> 'for cancellation';`,
          [employeeId, thisYear - 1]
        );
        if (Number(pending[0]?.cnt) > 0)
          throw new ForbiddenException(
            `You already have a pending Special Privilege Leave application for ${thisYear - 1} dates.`
          );
      }
      if (
        !excludeLeaveApplicationId &&
        (leaveDates as Date[]).some((d) => dayjs(d).year() < thisYear) &&
        ((leaveDates as Date[]).some((d) => dayjs(d).year() < thisYear - 1) || dayjs().format('YYYY-MM-DD') > lateDeadline)
      )
        throw new ForbiddenException(
          `Special Privilege Leave for ${thisYear - 1} dates can only be filed until ${dayjs(lateDeadline).format('MMMM D, YYYY')}.`
        );
      const perYear = new Map<number, number>();
      for (const d of leaveDates as Date[]) perYear.set(dayjs(d).year(), (perYear.get(dayjs(d).year()) ?? 0) + 1);
      for (const [year, requested] of perYear) {
        const used = Number(
          (
            await this.rawQuery(
              `SELECT COUNT(lad.leave_application_date_id) used
                 FROM leave_application la
                INNER JOIN leave_application_dates lad ON lad.leave_application_id_fk = la.leave_application_id
                INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
                WHERE la.employee_id_fk = ? AND lb.leave_name = 'Special Privilege Leave' AND YEAR(lad.leave_date) = ?
                  AND la.leave_application_id <> ?
                  AND la.status NOT IN ('cancelled','disapproved by supervisor','disapproved by hrdm','disapproved by hrmo')
                  AND lad.status NOT IN ('cancelled','disapproved')
                  AND NOT EXISTS (SELECT 1 FROM leave_add_back lab WHERE lab.leave_application_dates_id_fk = lad.leave_application_date_id)
                  ${
                    (await this.hasAddBackSourceColumn())
                      ? `AND NOT EXISTS (SELECT 1 FROM leave_credit_earnings lce
                                         WHERE lce.add_back_source_id = lad.leave_application_date_id AND lce.leave_benefits_id_fk = lb.leave_benefits_id)`
                      : ''
                  };`,
              [employeeId, year, excludeLeaveApplicationId ?? '']
            )
          )[0].used
        );
        // SPL credits added back in the ledger without a link to the leave date (HR adjustments such as
        // "Add back SPL credit used on June 9, 2026 due to work suspension." / "Add Back | Work Suspension ...");
        // the linked ones (leave_add_back, add_back_source_id) are already left out of "used" above
        const addedBack = Number(
          (
            await this.rawQuery(
              `SELECT COALESCE(SUM(lce.credit_value), 0) addedBack
                 FROM leave_credit_earnings lce
                INNER JOIN leave_benefits lb ON lb.leave_benefits_id = lce.leave_benefits_id_fk
                WHERE lce.employee_id_fk = ? AND lb.leave_name = 'Special Privilege Leave' AND YEAR(lce.credit_date) = ?
                  AND lce.deleted_at IS NULL AND LOWER(IFNULL(lce.remarks, '')) LIKE '%add back%'
                  ${(await this.hasAddBackSourceColumn()) ? 'AND lce.add_back_source_id IS NULL' : ''};`,
              [employeeId, year]
            )
          )[0].addedBack
        );
        const usedNet = Math.max(0, used - Math.floor(addedBack));
        if (usedNet + requested > LeaveApplicationService.SPL_DAYS_PER_YEAR)
          throw new ForbiddenException(
            `Special Privilege Leave is limited to ${LeaveApplicationService.SPL_DAYS_PER_YEAR} days per year. ` +
              `Already used/applied in ${year}: ${usedNet}${
                addedBack > 0 ? ` (${used} less ${Math.floor(addedBack)} added back)` : ''
              }; requested: ${requested}.`
          );
      }
    }
  }

  private addBackSourceColumn: boolean | null = null;

  /** leave_credit_earnings.add_back_source_id (work suspension add-backs) exists once the rework is deployed. */
  private async hasAddBackSourceColumn(): Promise<boolean> {
    if (this.addBackSourceColumn === null) {
      const rows = (await this.rawQuery(
        `SELECT COUNT(*) cnt FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'leave_credit_earnings' AND column_name = 'add_back_source_id';`
      )) as { cnt: string }[];
      this.addBackSourceColumn = Number(rows[0]?.cnt) > 0;
    }
    return this.addBackSourceColumn;
  }

  async createLeaveApplication(createLeaveApplication: CreateLeaveApplicationDto) {
    const { leaveBenefitId, employeeId } = createLeaveApplication;
    const benefitsId = (createLeaveApplication as unknown as { leaveBenefitsId?: string }).leaveBenefitsId ?? (leaveBenefitId as unknown as string);
    // separated employees file no more leave, except Terminal Leave (the end of their ledger)
    const benefitName = benefitsId
      ? (
          (await this.rawQuery(`SELECT leave_name leaveName FROM leave_benefits WHERE leave_benefits_id = ?;`, [benefitsId]))[0] as {
            leaveName: string;
          }
        )?.leaveName
      : null;
    if (benefitName !== 'Terminal Leave') await assertNotSeparated((sql, params) => this.rawQuery(sql, params), employeeId, 'Filing a leave');
    await this.validateLeaveFilingRules(employeeId, benefitsId, createLeaveApplication.leaveApplicationDates);

    // const pendingSameLeaveType = await this.crud().findOneOrNull({
    //   find: {
    //     where: [
    //       { leaveBenefitsId: leaveBenefitId, status: LeaveApplicationStatus.FOR_HRDM_APPROVAL, employeeId },
    //       { leaveBenefitsId: leaveBenefitId, status: LeaveApplicationStatus.FOR_HRMO_CREDIT_CERTIFICATION, employeeId },
    //       { leaveBenefitsId: leaveBenefitId, status: LeaveApplicationStatus.FOR_SUPERVISOR_APPROVAL, employeeId }
    //     ]
    //   }
    // });

    // console.log('test create leave: ', pendingSameLeaveType);
    // if (pendingSameLeaveType !== null)
    //   throw new ForbiddenException("You still have a pending Leave Application of the same Leave Type");
    // console.log('Leave Application: ', pendingSameLeaveType);

    const monthNow = new Date(Date.now()).getMonth() + 1;
    const now =
      new Date(Date.now()).getFullYear().toString() +
      '-' +
      monthNow.toString() +
      '-' +
      new Date(Date.now()).getDate().toString() +
      ' ' +
      new Date(Date.now()).getHours().toString() +
      ':' +
      new Date(Date.now()).getMinutes().toString() +
      ':' +
      new Date(Date.now()).getSeconds().toString();

    const result = this.dataSource.transaction(async (transactionEntityManager) => {
      const { leaveApplicationDates, ...rest } = createLeaveApplication;
      const companyId = await this.employeesService.getCompanyId(rest.employeeId);
      let supervisorId = null;

      /* UNCOMMENT IF rules change again regarding officer of the day approval
      const employeeAssignmentId = (await this.employeesService.getEmployeeDetails(rest.employeeId)).assignment.id;

      supervisorId = await this.officerOfTheDayService.getOfficerOfTheDayOrgByOrgId(employeeAssignmentId);
      */

      //supervisorId of hrd manager for gm leave application;
      const employeePosition = (await this.employeesService.getEmployeeDetails(rest.employeeId)).assignment.positionTitle;

      if (employeePosition === 'OIC-General Manager' || employeePosition === 'General Manager A')
        supervisorId = await this.employeesService.getHrdManagerId();

      if (supervisorId === null) {
        supervisorId = (await this.client.call<string, string, string>({
          action: 'send',
          payload: rest.employeeId,
          pattern: 'get_employee_supervisor_id',
          onError: (error) => new NotFoundException(error),
        })) as string;
      }

      const leaveApplication = await this.createLeaveApplicationTransaction(transactionEntityManager, {
        ...rest,
        supervisorId,
        dateOfFiling: new Date(now),
        status: LeaveApplicationStatus.FOR_HRMO_CREDIT_CERTIFICATION,
        forMonetization: typeof rest.leaveMonetization === 'undefined' ? false : true,
        leaveApplicationDates,
      });

      let leaveApplicationDatesResult;

      if (isArray(leaveApplicationDates)) {
        leaveApplicationDatesResult = await Promise.all(
          leaveApplicationDates.map(async (leaveDate) => {
            return await this.leaveApplicationDatesService.createApplicationDatesTransaction(transactionEntityManager, {
              leaveDate,
              leaveApplicationId: leaveApplication,
            });
          })
        );

        const leaveName = (
          await this.rawQuery(`SELECT leave_name leaveName FROM leave_benefits WHERE leave_benefits_id = ?`, [leaveApplication.leaveBenefitsId])
        )[0].leaveName;
        if (leaveName === 'Terminal Leave') {
          const terminalLeaveDay = leaveApplicationDates[0];
          const salaryGradeAmount = (await this.employeesService.getSalaryGradeOrDailyRateByEmployeeId(rest.employeeId)).salaryGradeAmount;

          const excessDates = parseInt(dayjs(terminalLeaveDay).format('DD'));
          const { dailyLeaveCredit, monetizationConstant } = (
            await this.rawQuery(
              `SELECT (SELECT value FROM ems_settings WHERE name= 'daily_leave_credit') dailyLeaveCredit, (SELECT value FROM ems_settings WHERE name= 'monetization_constant') monetizationConstant;`
            )
          )[0] as { dailyLeaveCredit: number; monetizationConstant: number };

          const excessCreditEarnings = Math.round(excessDates * dailyLeaveCredit * 1000) / 1000;
          const employeeLeaveLedger = (
            await this.rawQuery(`CALL sp_get_employee_ledger(?,?,?)`, [rest.employeeId, companyId, dayjs().year()])
          )[0] as LeaveLedger[];
          const finalBalance = employeeLeaveLedger[employeeLeaveLedger.length - 1];

          //2025-06-03 sabi ng HR round up daw
          const monetizedAmount: number =
            Math.round(
              (parseFloat(finalBalance.vacationLeaveBalance.toString()) +
                excessCreditEarnings +
                (parseFloat(finalBalance.sickLeaveBalance.toString()) + excessCreditEarnings)) *
                (salaryGradeAmount * monetizationConstant) *
                100
            ) / 100;

          const leaveMonetization = await this.leaveMonetizationService.createLeaveMonetization(
            transactionEntityManager,
            {
              convertedSl: excessCreditEarnings + parseFloat(finalBalance.sickLeaveBalance.toString()),
              convertedVl: excessCreditEarnings + parseFloat(finalBalance.vacationLeaveBalance.toString()),
              monetizationType: MonetizationType.TERMINAL,
              monetizedAmount,
            },
            leaveApplication
          );
        }
      } else {
        if (leaveApplicationDates !== null) {
          const { from, to } = leaveApplicationDates;
          leaveApplicationDatesResult = (
            await transactionEntityManager.query(`CALL sp_generate_date_range(?,?,?,?);`, [
              leaveApplication.employeeId,
              leaveApplication.id,
              from,
              to,
            ])
          )[0];
        } else {
          const {
            leaveMonetization: { convertedSl, convertedVl, monetizationType, monetizedAmount },
          } = rest;

          const leaveMonetization = await this.leaveMonetizationService.createLeaveMonetization(
            transactionEntityManager,
            { convertedSl, convertedVl, monetizationType, monetizedAmount },
            leaveApplication
          );
        }
      }
      return {
        leaveApplication,
        leaveApplicationDates: leaveApplicationDatesResult,
        numberOfDays: leaveApplicationDates !== null ? leaveApplicationDatesResult.length : null,
      };
    });
    return result;
  }

  /** fields the employee may change; the leave type, dates of filing and approvals are not editable */
  static readonly EDITABLE_FIELDS: Record<string, string> = {
    inPhilippines: 'in_philippines',
    abroad: 'abroad',
    inHospital: 'in_hospital',
    outPatient: 'out_patient',
    splWomen: 'spl_women',
    forMastersCompletion: 'for_masters_completion',
    forBarBoardReview: 'for_bar_board_review',
    studyLeaveOther: 'study_leave_other',
    requestedCommutation: 'requested_commutation',
    isLateFiling: 'is_late_filing',
    lateFilingJustification: 'late_filing_justification',
  };

  /**
   * Employee edits own leave application while it is not yet certified by the HRMO (status "for hrmo credit certification").
   * Everything but the leave type can be changed: the leave dates and the details (place, illness, study, commutation, late filing).
   * Monetization and terminal leave applications cannot be edited (cancel and file again).
   */
  async updateLeaveApplication(leaveApplicationId: string, dto: UpdateLeaveApplicationDto) {
    const { employeeId, leaveApplicationDates } = dto;
    const leaveBenefitId = ((dto as unknown as { leaveBenefitsId?: string }).leaveBenefitsId ?? dto.leaveBenefitId) as unknown as string;

    return await this.dataSource.transaction(async (em) => {
      // lock the row: HRMO certification at the same time waits for this edit
      const current = (
        (await em.query(
          `SELECT la.employee_id_fk employeeId, la.status, la.leave_benefits_id_fk leaveBenefitsId, la.for_monetization forMonetization,
                  la.is_terminal_leave isTerminalLeave, lb.leave_name leaveName
             FROM leave_application la
            INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
            WHERE la.leave_application_id = ? FOR UPDATE;`,
          [leaveApplicationId]
        )) as {
          employeeId: string;
          status: LeaveApplicationStatus;
          leaveBenefitsId: string;
          forMonetization: number;
          isTerminalLeave: number;
          leaveName: string;
        }[]
      )[0];

      if (!current) throw new NotFoundException('Leave application not found.');
      await assertNotSeparated((sql, params) => em.query(sql, params), current.employeeId, 'Editing a leave');
      if (employeeId && current.employeeId !== employeeId) throw new ForbiddenException('You can only edit your own leave application.');
      if (current.status !== LeaveApplicationStatus.FOR_HRMO_CREDIT_CERTIFICATION)
        throw new ForbiddenException('This leave application can no longer be edited. It has already been certified by the HRMO.');
      if (leaveBenefitId && leaveBenefitId !== current.leaveBenefitsId) throw new ForbiddenException('The leave type cannot be changed.');
      if (Number(current.forMonetization) === 1 || Number(current.isTerminalLeave) === 1 || current.leaveName === 'Terminal Leave')
        throw new ForbiddenException('Monetization and terminal leave applications cannot be edited. Cancel it and file again.');

      // 1. details
      const sets: string[] = [];
      const values: unknown[] = [];
      for (const [field, column] of Object.entries(LeaveApplicationService.EDITABLE_FIELDS)) {
        if (field in dto) {
          sets.push(`${column} = ?`);
          values.push((dto as Record<string, unknown>)[field] ?? null);
        }
      }
      if (sets.length)
        await em.query(`UPDATE leave_application SET ${sets.join(', ')} WHERE leave_application_id = ?;`, [...values, leaveApplicationId]);

      // 2. leave dates (only when sent): replace the dates
      let dates: unknown = undefined;
      if (leaveApplicationDates !== undefined && leaveApplicationDates !== null) {
        let newDates: string[] = [];
        if (isArray(leaveApplicationDates)) newDates = (leaveApplicationDates as Date[]).map((d) => dayjs(d).format('YYYY-MM-DD'));
        if (newDates.length === 0 && !isArray(leaveApplicationDates) && !(leaveApplicationDates as { from: Date }).from)
          throw new ForbiddenException('Select the leave dates.');

        await this.validateLeaveFilingRules(current.employeeId, current.leaveBenefitsId, leaveApplicationDates, leaveApplicationId);

        await em.query(`DELETE FROM leave_application_dates WHERE leave_application_id_fk = ?;`, [leaveApplicationId]);
        if (isArray(leaveApplicationDates)) {
          dates = await Promise.all(
            (leaveApplicationDates as Date[]).map(async (leaveDate) =>
              this.leaveApplicationDatesService.createApplicationDatesTransaction(em, {
                leaveDate,
                leaveApplicationId: { id: leaveApplicationId } as LeaveApplication,
              })
            )
          );
        } else {
          const { from, to } = leaveApplicationDates as { from: Date; to: Date };
          dates = (await em.query(`CALL sp_generate_date_range(?,?,?,?);`, [current.employeeId, leaveApplicationId, from, to]))[0];
        }

        // no overlap with the employee's other leave applications
        const overlap = (await em.query(
          `SELECT DATE_FORMAT(lad.leave_date, '%Y-%m-%d') leaveDate
             FROM leave_application_dates lad
            INNER JOIN leave_application la ON la.leave_application_id = lad.leave_application_id_fk
            WHERE la.employee_id_fk = ? AND la.leave_application_id <> ?
              AND la.status NOT IN ('cancelled','disapproved by supervisor','disapproved by hrdm','disapproved by hrmo')
              AND lad.status NOT IN ('cancelled','disapproved')
              AND lad.leave_date IN (SELECT leave_date FROM leave_application_dates WHERE leave_application_id_fk = ?);`,
          [current.employeeId, leaveApplicationId, leaveApplicationId]
        )) as { leaveDate: string }[];
        if (overlap.length)
          throw new ForbiddenException(`You already have a leave on: ${overlap.map((o) => dayjs(o.leaveDate).format('MMM DD, YYYY')).join(', ')}.`);
      }

      return { leaveApplicationId, leaveApplicationDates: dates, numberOfDays: isArray(dates) ? dates.length : undefined };
    });
  }

  async getLeaveApplicationByEmployeeId(employeeId: string) {
    try {
      const ongoing = await this.getOngoingLeaveApplicationByEmployeeIdStatus(employeeId);
      const approved = await this.getLeaveApplicationByEmployeeIdStatus(employeeId, LeaveApplicationStatus.APPROVED);
      const disapproved = await this.getDisapprovedLeaveApplicationByEmployeeIdStatus(employeeId);
      const cancelled = await this.getLeaveApplicationByEmployeeIdStatus(employeeId, LeaveApplicationStatus.CANCELLED);

      return {
        ongoing,
        completed: [...approved, ...disapproved, ...cancelled].sort(
          (a, b) => new Date(b.dateOfFiling).getTime() - new Date(a.dateOfFiling).getTime()
        ),
      };
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getLeaveApplicationById(id: string) {
    try {
      const leaveApplications = await this.rawQuery<string, LeaveApplicationType[]>(
        `SELECT
                la.employee_id_fk employeeId,
                la.leave_application_id id,
                if(la.is_late_filing=1,'true','false') isLateFiling,
                la.late_filing_justification lateFilingJustification,
                lb.leave_name leaveName,
                lb.leave_types leaveType,
                la.reference_no referenceNo,
                DATE_FORMAT(la.date_of_filing, '%Y-%m-%d %H:%i:%s') dateOfFiling,
                la.status \`status\`,
                la.reference_no referenceNo,
                lb.maximum_credits maximumCredits,
                la.hrmo_approved_by hrmoApprovedBy,
                la.hrdm_approved_by hrdmApprovedBy,
                DATE_FORMAT(la.hrmo_approval_date, '%Y-%m-%d %H:%i%:%s') hrmoApprovalDate,
                DATE_FORMAT(la.hrdm_approval_date, '%Y-%m-%d %H:%i%:%s') hrdmApprovalDate,
                DATE_FORMAT(la.supervisor_approval_date, '%Y-%m-%d %H:%i%:%s') supervisorApprovalDate,
                la.supervisor_disapproval_remarks supervisorDisapprovalRemarks,
                DATE_FORMAT(la.hrdm_approval_date, '%Y-%m-%d %H:%i%:%s') hrdmApprovalDate,
                la.hrdm_disapproval_remarks hrdmDisapprovalRemarks,
                la.cancel_reason cancelReason,
                la.supervisor_id_fk supervisorId,
                get_leave_date_cancellation_status(la.leave_application_id) leaveDateStatus,
                DATE_FORMAT(la.cancel_date,'%Y-%m-%d %H:%i:%s') cancelDate,
                la.late_filing_justification lateFilingJustification,
                get_leave_date_cancellation_remarks(la.leave_application_id) leaveDateCancellationRemarks 
            FROM leave_application la 
              INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk 
          WHERE la.leave_application_id = ? 
          ORDER BY la.date_of_filing DESC;`,
        [id]
      );

      const { debitValue } = (await this.rawQuery(`SELECT get_debit_value(?) debitValue`, [id]))[0];

      const leaveApplicationsWithDates = await Promise.all(
        leaveApplications.map(async (leaveApplication) => {
          const {
            hrdmApprovedBy,
            hrmoApprovedBy,
            hrdmApprovalDate,
            hrmoApprovalDate,
            employeeId,
            supervisorApprovalDate,
            ...restOfLeaveApplication
          } = leaveApplication;

          const hrdmDetails = hrdmApprovedBy === null ? null : await this.employeesService.getEmployeeDetailsWithSignature(hrdmApprovedBy);
          //const hrdmSignature = hrdmApprovedBy ===
          const hrmoDetails = hrmoApprovedBy === null ? null : await this.employeesService.getEmployeeDetailsWithSignature(hrmoApprovedBy);

          const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
            `
              SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
          `,
            [leaveApplication.id]
          );

          const employeeDetails = await this.employeesService.getEmployeeDetailsWithSignature(employeeId);

          const supervisorDetails = await this.employeesService.getEmployeeDetailsWithSignature(leaveApplication.supervisorId);

          const forCancellationLeaveDates = (
            (await this.leaveApplicationDatesService.getLeaveDatesByLeaveApplicationIdAndStatus(
              leaveApplication.id,
              LeaveDayStatus.FOR_CANCELLATION
            )) as { leaveDate: string }[]
          ).map((ld) => ld.leaveDate);

          const cancelledLeaveDates = (
            (await this.leaveApplicationDatesService.getLeaveDatesByLeaveApplicationIdAndStatus(leaveApplication.id, LeaveDayStatus.CANCELLED)) as {
              leaveDate: string;
            }[]
          ).map((ld) => ld.leaveDate);

          return {
            employeeName: employeeDetails.employeeFullName,
            employeeSignature: employeeDetails.signatureUrl,
            hrdmApprovedByName: hrdmApprovedBy !== null ? hrdmDetails.employeeFullName : null,
            hrdmSignature: hrdmApprovedBy !== null ? hrdmDetails.signatureUrl : null,
            hrdmApprovalDate,
            hrmoApprovalDate,
            hrmoApprovedByName: hrmoApprovedBy !== null ? hrmoDetails.employeeFullName : null,
            hrmoSignature: hrmoApprovedBy !== null ? hrmoDetails.signatureUrl : null,
            supervisorName: supervisorDetails.employeeFullName,
            supervisorApprovalDate,
            supervisorSignature: supervisorDetails.signatureUrl,
            ...restOfLeaveApplication,
            debitValue,
            leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
            forCancellationLeaveDates,
            cancelledLeaveDates,
          };
        })
      );
      return leaveApplicationsWithDates;
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getOngoingLeaveApplicationByEmployeeIdStatus(employeeId: string) {
    try {
      const leaveApplications = await this.rawQuery<string, LeaveApplicationType[]>(
        `SELECT
            la.leave_application_id id,
            lb.leave_name leaveName,
            la.reference_no referenceNo,
            la.for_monetization forMonetization,
            DATE_FORMAT(la.date_of_filing, '%Y-%m-%d %H:%i:%s') dateOfFiling,
            la.is_late_filing isLateFiling,
            la.late_filing_justification lateFilingJustification,
            la.status \`status\`,
            la.cancel_reason cancelReason,
            DATE_FORMAT(la.cancel_date,'%Y-%m-%d %H:%i:%s') cancelDate,
            la.for_monetization forMonetization
            FROM leave_application la 
              INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
          WHERE la.employee_id_fk = ? AND la.status <> 'approved' AND la.status NOT LIKE '%disapproved%' AND la.status <> 'cancelled' 
          ORDER BY la.date_of_filing DESC;`,
        [employeeId]
      );

      const leaveApplicationsWithDates = await Promise.all(
        leaveApplications.map(async (leaveApplication) => {
          const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
            `
              SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
          `,
            [leaveApplication.id]
          );
          let monetizationDetails = null;
          if (leaveApplication.leaveName === 'Monetization') {
            monetizationDetails = await this.leaveMonetizationService.crud().findOneOrNull({
              find: {
                select: {
                  id: true,
                  convertedSl: true,
                  monetizedAmount: true,
                  convertedVl: true,
                  monetizationType: true,
                  leaveApplicationId: { id: true },
                },
                where: { leaveApplicationId: { id: leaveApplication.id } },
              },
            });
          }

          return {
            ...leaveApplication,
            ...monetizationDetails,
            id: leaveApplication.id,
            leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
          };
        })
      );

      return leaveApplicationsWithDates;
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getDisapprovedLeaveApplicationByEmployeeIdStatus(employeeId: string) {
    try {
      const leaveApplications = await this.rawQuery<string, LeaveApplicationType[]>(
        `SELECT
            la.leave_application_id id,
            lb.leave_name leaveName,
            DATE_FORMAT(la.date_of_filing, '%Y-%m-%d %H:%i:%s') dateOfFiling,
            la.status \`status\`,
            la.cancel_reason cancelReason,
            la.reference_no referenceNo,
            la.is_late_filing isLateFiling,
            la.late_filing_justification lateFilingJustification,
            DATE_FORMAT(la.cancel_date,'%Y-%m-%d %H:%i%:%s') cancelDate 
            FROM leave_application la 
              INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
          WHERE la.employee_id_fk = ? AND (la.status = 'disapproved by hrmo' OR la.status = 'disapproved by supervisor' OR la.status = 'disapproved by hrdm')  
          ORDER BY la.date_of_filing DESC;`,
        [employeeId]
      );

      const leaveApplicationsWithDates = await Promise.all(
        leaveApplications.map(async (leaveApplication) => {
          const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
            `
              SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
          `,
            [leaveApplication.id]
          );
          return { ...leaveApplication, leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)) };
        })
      );
      return leaveApplicationsWithDates;
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getLeaveApplicationByEmployeeIdStatus(employeeId: string, status: LeaveApplicationStatus) {
    try {
      const leaveApplications = (await this.rawQuery<string, LeaveApplicationType[]>(
        `SELECT
            la.leave_application_id id,
            lb.leave_name leaveName,
            DATE_FORMAT(la.date_of_filing, '%Y-%m-%d %H:%i%:%s') dateOfFiling,
            la.status \`status\`,
            DATE_FORMAT(la.hrmo_approval_date, '%Y-%m-%d %H:%i%:%s') hrmoApprovalDate,
            DATE_FORMAT(la.supervisor_approval_date, '%Y-%m-%d %H:%i%:%s') supervisorApprovalDate,
            la.supervisor_disapproval_remarks supervisorDisapprovalRemarks,
            DATE_FORMAT(la.hrdm_approval_date, '%Y-%m-%d %H:%i%:%s') hrdmApprovalDate,
            la.hrdm_disapproval_remarks hrdmDisapprovalRemarks,
            la.cancel_reason cancelReason,
            la.for_monetization forMonetization,
            la.reference_no referenceNo,
            la.is_late_filing isLateFiling,
            la.late_filing_justification lateFilingJustification,
            DATE_FORMAT(la.cancel_date,'%Y-%m-%d %H:%i%:%s') cancelDate 
            FROM leave_application la 
              INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
          WHERE la.employee_id_fk = ? AND la.status = ? 
          ORDER BY la.date_of_filing DESC;`,
        [employeeId, status]
      )) as LeaveApplicationType[];

      const leaveApplicationsWithDates = await Promise.all(
        leaveApplications.map(async (leaveApplication) => {
          const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
            `
              SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
          `,
            [leaveApplication.id]
          );

          let monetizationDetails = null;
          if (leaveApplication.leaveName === 'Monetization') {
            monetizationDetails = await this.leaveMonetizationService.crud().findOneOrNull({
              find: {
                select: {
                  id: true,
                  convertedSl: true,
                  monetizedAmount: true,
                  convertedVl: true,
                  monetizationType: true,
                  leaveApplicationId: { id: true },
                },
                where: { leaveApplicationId: { id: leaveApplication.id } },
              },
            });
          }

          return {
            ...leaveApplication,
            leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
            ...monetizationDetails,
            id: leaveApplication.id,
            //leaveMonetizationId: monetizationDetails.id,
          };
        })
      );

      return leaveApplicationsWithDates;
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getVacationLeaveDetails(leaveApplicationId: string, isRPC?: boolean) {
    try {
      const vacationLeaveDetails = await this.rawQuery<string, VacationLeaveDetails[]>(
        `SELECT 
          COALESCE(IF(in_philippines IS NOT NULL OR '','Within the Philippines',null),IF(abroad IS NOT NULL OR '','Abroad',null)) inPhilippinesOrAbroad,
          COALESCE(in_philippines,abroad) location
       FROM leave_application WHERE leave_application_id = ?`,
        [leaveApplicationId]
      );
      return vacationLeaveDetails[0];
    } catch (error) {
      if (isRPC) throw new RpcException(error.message);
      throw new NotFoundException(error.message);
    }
  }

  async getSickLeaveDetails(leaveApplicationId: string, isRPC?: boolean) {
    try {
      const sickLeaveDetails = await this.rawQuery<string, SickLeaveDetails[]>(
        `
        SELECT 
            COALESCE(IF(in_hospital IS NOT NULL OR '','In Hospital',null),IF(out_patient IS NOT NULL OR '','Out Patient',null)) hospital,
            COALESCE(in_hospital,out_patient) illness 
         FROM leave_application WHERE leave_application_id = ?
        `,
        [leaveApplicationId]
      );

      return sickLeaveDetails[0];
    } catch (error) {
      if (isRPC) throw new RpcException(error.message);
      throw new NotFoundException(error.message);
    }
  }

  async getStudyLeaveDetails(leaveApplicationId: string, isRPC?: boolean) {
    try {
      const studyLeaveDetails = await this.rawQuery<string, StudyLeaveDetails[]>(
        `
        SELECT 
            IF(for_masters_completion IS NULL,false,for_masters_completion) forMastersCompletion,
            IF(for_bar_board_review IS NULL,FALSE,for_bar_board_review) forBarBoardReview,
            study_leave_other studyLeaveOther
         FROM leave_application WHERE leave_application_id = ?
        `,
        [leaveApplicationId]
      );
      return studyLeaveDetails[0];
    } catch (error) {
      if (isRPC) throw new RpcException(error.message);
      throw new NotFoundException(error.message);
    }
  }

  async getSpecialLeaveBenefitsForWomenDetails(leaveApplicationId: string, isRPC?: boolean) {
    try {
      const specialLeaveBenefitsForWomenDetails = await this.rawQuery<string, { splWomen: string }[]>(
        `
        SELECT spl_women splWomen FROM leave_application WHERE leave_application_id = ?
      `,
        [leaveApplicationId]
      );
      return specialLeaveBenefitsForWomenDetails[0];
    } catch (error) {
      if (isRPC) throw new RpcException(error.message);
      throw new NotFoundException(error.message);
    }
  }

  async getLeaveApplicationDetails(leaveApplicationId: string, employeeId: string) {
    const leaveApplicationBasicInfo = (await this.getLeaveApplicationById(leaveApplicationId))[0];
    const _id = employeeId;
    const employeeDetails = await this.client.call<
      string,
      string,
      {
        userId: string;
        companyId: string;
        assignment: {
          id: string;
          name: string;
          positionId: string;
          positionTitle: string;
        };
        userRole: string;
      }
    >({
      action: 'send',
      payload: _id,
      pattern: 'find_employee_ems',
      onError: (error) => new NotFoundException(error),
    });

    const { leaveName } = leaveApplicationBasicInfo;
    if (
      leaveName === 'Vacation Leave' ||
      leaveName === 'Special Privilege Leave' ||
      leaveName === 'Forced Leave' ||
      leaveName === 'Leave Without Pay'
    ) {
      const leaveApplicationDetails = await this.getVacationLeaveDetails(leaveApplicationId);
      return { employeeDetails, leaveApplicationBasicInfo, leaveApplicationDetails };
    } else if (leaveName === 'Sick Leave') {
      const leaveApplicationDetails = await this.getSickLeaveDetails(leaveApplicationId);
      return { employeeDetails, leaveApplicationBasicInfo, leaveApplicationDetails };
    } else if (leaveName === 'Study Leave') {
      const leaveApplicationDetails = await this.getStudyLeaveDetails(leaveApplicationId);
      return { employeeDetails, leaveApplicationBasicInfo, leaveApplicationDetails };
    } else if (leaveName === 'Special Leave Benefits for Women') {
      const leaveApplicationDetails = await this.getSpecialLeaveBenefitsForWomenDetails(leaveApplicationId);
      return { employeeDetails, leaveApplicationBasicInfo, leaveApplicationDetails };
    } else if (leaveName === 'Monetization') {
      const leaveApplicationDetails = await this.getFormattedMonetizationDetails(leaveApplicationId);
      return { employeeDetails, leaveApplicationBasicInfo, leaveApplicationDetails };
    } else if (leaveName === 'Terminal Leave') {
      const leaveApplicationDetails = await this.getTerminalLeaveDetails(leaveApplicationId);
      return { employeeDetails, leaveApplicationBasicInfo, leaveApplicationDetails };
    } else {
      return { employeeDetails, leaveApplicationBasicInfo };
    }
  }

  async getTerminalLeaveDetails(leaveApplicationId: string) {
    const monetizationDetails = await this.getMonetizationDetails(leaveApplicationId);
    const leaveApplication = await this.crud().findOne({ find: { select: { id: true, employeeId: true }, where: { id: leaveApplicationId } } });
    const leaveApplicationDate = await this.leaveApplicationDatesService
      .crud()
      .findOne({ find: { select: { id: true, leaveDate: true }, where: { leaveApplicationId: leaveApplication } } });
    const { dailyLeaveCredit } = (await this.rawQuery(`SELECT value dailyLeaveCredit FROM ems_settings WHERE name= 'daily_leave_credit';`))[0] as {
      dailyLeaveCredit: number;
    };
    const excessCreditEarnings =
      Math.round(parseFloat(dailyLeaveCredit.toString()) * parseInt(dayjs(leaveApplicationDate.leaveDate).format('DD')) * 1000) / 1000;

    const { convertedSl, convertedVl, monetizedAmount } = monetizationDetails;
    const formattedMonetizedAmount = Math.trunc(parseFloat(monetizedAmount.toString()) * 1000) / 1000;
    return {
      monetizedAmount:
        '₱ ' +
        formattedMonetizedAmount.toLocaleString(undefined, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      slBalance: {
        beforeTerminalLeave: Math.trunc((parseFloat(convertedSl.toString()) - excessCreditEarnings) * 1000) / 1000,
        afterTerminalLeave: parseFloat(convertedSl.toString()),
      },
      vlBalance: {
        beforeTerminalLeave: Math.trunc((parseFloat(convertedVl.toString()) - excessCreditEarnings) * 1000) / 1000,
        afterTerminalLeave: parseFloat(convertedVl.toString()),
      },
    };
  }

  async getFormattedMonetizationDetails(leaveApplicationId: string) {
    const { convertedSl, convertedVl, monetizedAmount, monetizationType } = await this.getMonetizationDetails(leaveApplicationId);
    const formattedMonetizedAmount = Math.trunc(parseFloat(monetizedAmount.toString()) * 1000) / 1000;
    return {
      monetizationType,
      monetizedAmount:
        '₱ ' +
        formattedMonetizedAmount.toLocaleString(undefined, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      convertedSl,
      convertedVl,
    };
  }

  async getMonetizationDetails(leaveApplicationId: string) {
    return await this.leaveMonetizationService.crud().findOne({
      find: {
        select: { convertedSl: true, id: true, convertedVl: true, leaveApplicationId: { id: true }, monetizedAmount: true, monetizationType: true },
        where: { leaveApplicationId: { id: leaveApplicationId } },
      },
    });
  }

  /** excludeLeaveApplicationId: the leave being edited (its own dates stay selectable) */
  async getUnavailableDates(employeeId: string, excludeLeaveApplicationId?: string) {
    /*
     return await this.rawQuery(
      `
      SELECT DISTINCT unavailableDates.unavailableDate \`date\`, type 
      FROM 
      ((SELECT DATE_FORMAT(leave_date, '%Y-%m-%d') AS unavailableDate,'Leave' AS type FROM leave_application la 
        INNER JOIN leave_application_dates lad ON la.leave_application_id=lad.leave_application_id_fk 
        WHERE la.employee_id_fk = ? AND (la.status = 'approved' OR la.status='for hrmo credit certification' OR la.status='for hrdm approval' or la.status='for supervisor approval'
        ))
      UNION 
      (SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') unavailableDate,'Holiday' AS type FROM holidays 
      WHERE holiday_date BETWEEN DATE_SUB(DATE_SUB(now(), INTERVAL 6 MONTH),INTERVAL 1 DAY) AND DATE_ADD(DATE_ADD(now(), INTERVAL 6 MONTH),INTERVAL 1 DAY))) AS unavailableDates 
      ORDER BY unavailableDates.unavailableDate ASC`,
      [employeeId]
    );now() dateTimeNow 
    */
    const unavailableDates = await this.rawQuery(
      `
      SELECT DISTINCT unavailableDates.unavailableDate \`date\`, type 
      FROM 
      ((SELECT DATE_FORMAT(leave_date, '%Y-%m-%d') AS unavailableDate,'Leave' AS type FROM leave_application la 
        INNER JOIN leave_application_dates lad ON la.leave_application_id=lad.leave_application_id_fk 
        WHERE la.employee_id_fk = ? AND la.leave_application_id <> ? AND ( (la.status = 'approved' AND lad.status = 'approved') OR (la.status = 'approved' AND lad.status = 'for cancellation') OR la.status='for hrmo credit certification' OR la.status='for hrdm approval' or la.status='for supervisor approval'))
      UNION 
      (SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') unavailableDate,'Holiday' AS type FROM holidays 
      WHERE holiday_date BETWEEN DATE_SUB(DATE_SUB(now(), INTERVAL 6 MONTH),INTERVAL 1 DAY) AND DATE_ADD(DATE_ADD(now(), INTERVAL 6 MONTH),INTERVAL 1 DAY))) AS unavailableDates 
      ORDER BY unavailableDates.unavailableDate ASC;`,
      [employeeId, excludeLeaveApplicationId ?? '']
    );
    const dateTimeNow = await this.rawQuery(`SELECT DATE_FORMAT(now(),'%Y-%m-%d') dateTimeNow;`);
    return {
      unavailableDates,
      dateTimeNow: dateTimeNow[0].dateTimeNow,
    };
  }

  async getLeavesForHrApproval() {
    return await this.getLeavesByLeaveApplicationStatus(LeaveApplicationStatus.ONGOING);
  }

  async getLeavesForHrdm() {
    const forApproval = await this.getLeavesByLeaveApplicationStatus(LeaveApplicationStatus.FOR_HRDM_APPROVAL);
    const completed = await this.getCompletedLeavesForHrdm();
    return { forApproval, completed: { approved: completed.approved, disapproved: completed.disapproved, cancelled: completed.cancelled } };
  }

  async getCompletedLeavesForHrdm() {
    const leaves = <LeaveApplication[]>await this.crud().findAll({
      find: {
        select: {
          id: true,
          abroad: true,
          dateOfFiling: true,
          employeeId: true,
          forBarBoardReview: true,
          forMastersCompletion: true,
          forMonetization: true,
          hrdmApprovalDate: true,
          hrdmDisapprovalRemarks: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          supervisorDisapprovalRemarks: true,
          inHospital: true,
          inPhilippines: true,
          supervisorId: true,
          studyLeaveOther: true,
          referenceNo: true,
          lateFilingJustification: true,
          isTerminalLeave: true,
          outPatient: true,
          cancelDate: true,
          cancelReason: true,
          requestedCommutation: true,
          splWomen: true,
          leaveBenefitsId: { id: true, leaveName: true, leaveType: true },
          status: true,
        },
        relations: { leaveBenefitsId: true },
        where: [
          { status: LeaveApplicationStatus.DISAPPROVED_BY_HRDM },
          { status: LeaveApplicationStatus.APPROVED },
          { status: LeaveApplicationStatus.DISAPPROVED_BY_HRMO },
          { status: LeaveApplicationStatus.DISAPPROVED_BY_SUPERVISOR },
          { status: LeaveApplicationStatus.CANCELLED },
        ],
      },
    });

    const approved = [];
    const disapproved = [];
    const cancelled = [];

    const leavesDetails = await Promise.all(
      leaves.map(async (leave) => {
        const { employeeId, supervisorId, leaveBenefitsId, ...rest } = leave;
        const employeeSupervisorNames = (await this.client.call<
          string,
          { employeeId: string; supervisorId: string },
          { employeeName: string; supervisorName: string }
        >({
          action: 'send',
          payload: { employeeId, supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        })) as { employeeName: string; supervisorName: string };

        const leaveDates = (await this.leaveApplicationDatesService.crud().findAll({
          find: { where: { leaveApplicationId: { id: leave.id } }, select: { leaveDate: true }, order: { leaveDate: 'ASC' } },
        })) as LeaveApplicationDates[];

        const _leaveDates = await Promise.all(
          leaveDates.map(async (leaveDate) => {
            return leaveDate.leaveDate;
          })
        );
        const { employeeName, supervisorName } = employeeSupervisorNames;

        switch (leave.status) {
          case LeaveApplicationStatus.DISAPPROVED_BY_HRDM ||
            LeaveApplicationStatus.DISAPPROVED_BY_HRMO ||
            LeaveApplicationStatus.DISAPPROVED_BY_SUPERVISOR:
            disapproved.push({
              ...rest,
              employee: { employeeId, employeeName },
              supervisor: { supervisorId, supervisorName },
              leaveBenefitsId: leaveBenefitsId.id,
              leaveName: leaveBenefitsId.leaveName,
              leaveDates: _leaveDates,
            });
            break;
          case LeaveApplicationStatus.APPROVED:
            approved.push({
              ...rest,
              employee: { employeeId, employeeName },
              supervisor: { supervisorId, supervisorName },
              leaveBenefitsId: leaveBenefitsId.id,
              leaveName: leaveBenefitsId.leaveName,
              leaveDates: _leaveDates,
            });
            break;
          case LeaveApplicationStatus.CANCELLED:
            cancelled.push({
              ...rest,
              employee: { employeeId, employeeName },
              supervisor: { supervisorId, supervisorName },
              leaveBenefitsId: leaveBenefitsId.id,
              leaveName: leaveBenefitsId.leaveName,
              leaveDates: _leaveDates,
            });
            break;
          default:
            break;
        }

        // return {
        //   ...rest,
        //   employee: { employeeId, employeeName },
        //   supervisor: { supervisorId, supervisorName },
        //   leaveName: leaveBenefitsId.leaveName,
        //   leaveDates: _leaveDates,
        // };
      })
    );
    //return leavesDetails;
    return { approved, disapproved, cancelled };
  }

  async getLeavesForHrdmV2() {
    const leaves = <LeaveApplication[]>await this.crud().findAll({
      find: {
        select: {
          id: true,
          abroad: true,
          dateOfFiling: true,
          employeeId: true,
          forBarBoardReview: true,
          forMastersCompletion: true,
          forMonetization: true,
          hrdmApprovalDate: true,
          hrdmDisapprovalRemarks: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          supervisorDisapprovalRemarks: true,
          inHospital: true,
          lateFilingJustification: true,
          inPhilippines: true,
          isTerminalLeave: true,
          isLateFiling: true,
          supervisorId: true,
          studyLeaveOther: true,
          hrdmApprovedBy: true,
          hrmoApprovedBy: true,
          outPatient: true,
          cancelDate: true,
          cancelReason: true,
          referenceNo: true,
          requestedCommutation: true,
          splWomen: true,
          leaveBenefitsId: { id: true, leaveName: true, leaveType: true },
          status: true,
        },
        relations: { leaveBenefitsId: true },
        where: [
          {
            status: LeaveApplicationStatus.FOR_HRDM_APPROVAL,
            dateOfFiling: Between(
              dayjs(dayjs().subtract(6, 'month').format('YYYY-MM') + '-01').toDate(),
              dayjs(dayjs().format('YYYY-MM') + '-' + dayjs().daysInMonth()).toDate()
            ),
          },
          {
            status: LeaveApplicationStatus.APPROVED,
            dateOfFiling: Between(
              dayjs(dayjs().subtract(6, 'month').format('YYYY-MM') + '-01').toDate(),
              dayjs(dayjs().format('YYYY-MM') + '-' + dayjs().daysInMonth()).toDate()
            ),
          },
          {
            status: LeaveApplicationStatus.DISAPPROVED_BY_HRDM,
            dateOfFiling: Between(
              dayjs(dayjs().subtract(6, 'month').format('YYYY-MM') + '-01').toDate(),
              dayjs(dayjs().format('YYYY-MM') + '-' + dayjs().daysInMonth()).toDate()
            ),
          },
        ],
        order: { dateOfFiling: 'DESC' },
      },
    });

    const leavesDetails = await Promise.all(
      leaves.map(async (leave) => {
        const {
          employeeId,
          supervisorId,
          hrmoApprovedBy,
          hrmoApprovalDate,
          hrdmApprovedBy,
          hrdmApprovalDate,
          leaveBenefitsId,
          dateOfFiling,
          ...rest
        } = leave;
        const employeeSupervisorNames = (await this.client.call<
          string,
          { employeeId: string; supervisorId: string },
          { employeeName: string; supervisorName: string }
        >({
          action: 'send',
          payload: { employeeId, supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        })) as { employeeName: string; supervisorName: string };

        const _hrmoApprovedBy = (await this.employeesService.getBasicEmployeeDetails(hrmoApprovedBy)).employeeFullName;

        const employeeDetails = await this.employeesService.getBasicEmployeeDetailsWithSignature(employeeId);

        const leaveDates = (await this.leaveApplicationDatesService.crud().findAll({
          find: { where: { leaveApplicationId: { id: leave.id } }, select: { leaveDate: true }, order: { leaveDate: 'ASC' } },
        })) as LeaveApplicationDates[];

        const _leaveDates = await Promise.all(
          leaveDates.map(async (leaveDate) => {
            return leaveDate.leaveDate;
          })
        );
        let monetizationDetails = null;
        let terminalLeaveDetails = null;

        if (leaveBenefitsId.leaveName === 'Monetization') monetizationDetails = await this.getFormattedMonetizationDetails(leave.id);
        if (leaveBenefitsId.leaveName === 'Terminal Leave') terminalLeaveDetails = await this.getTerminalLeaveDetails(leave.id);

        const { employeeName, supervisorName } = employeeSupervisorNames;
        return {
          ...rest,
          dateOfFiling: dayjs(dateOfFiling).format('YYYY-MM-DD'),
          leaveBenefitsId: leaveBenefitsId.id,
          leaveName: leaveBenefitsId.leaveName,
          hrmoApprovedBy: _hrmoApprovedBy,
          hrmoApprovalDate,
          hrdmApprovedBy,
          hrdmApprovalDate,
          ...monetizationDetails,
          ...terminalLeaveDetails,
          ...terminalLeaveDetails,
          id: rest.id,
          employee: { employeeId, employeeName, companyId: employeeDetails.companyId, signatureUrl: employeeDetails.signatureUrl },
          supervisor: { supervisorId, supervisorName },
          leaveDates: _leaveDates,
        };
      })
    );
    return leavesDetails;
  }

  async getLeavesByYearMonth(yearMonth: string) {
    const _yearMonth = dayjs(yearMonth + '-01').format('YYYY-MM');
    return await this.getLeavesWhere(`DATE_FORMAT(date_of_filing, '%Y-%m') = ?`, [_yearMonth]);
  }

  /**
   * HR leave list default: filed in the last `days` days, plus anything still waiting for an action whatever its date
   * (the whole history was loaded on every page open).
   */
  async getRecentLeaves(days = 60) {
    const d = Math.min(Math.max(Math.floor(Number(days) || 60), 1), 366);
    return await this.getLeavesWhere(
      `(date_of_filing >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
        OR status IN ('for supervisor approval', 'for hrmo approval', 'for hrmo certification', 'for hrmo credit certification', 'for hrdm approval', 'ongoing'))`,
      [d]
    );
  }

  /** leaves filed from date_from to date_to (inclusive), at most a year */
  async getLeavesByFilingDateRange(dateFrom: string, dateTo: string) {
    const ok = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? ''));
    if (!ok(dateFrom) || !ok(dateTo)) throw new HttpException('Select a valid date from and date to.', HttpStatus.BAD_REQUEST);
    if (dateFrom > dateTo) throw new HttpException('Date from must be on or before date to.', HttpStatus.BAD_REQUEST);
    if (dayjs(dateTo).diff(dayjs(dateFrom), 'day') > 366) throw new HttpException('Please select at most one year.', HttpStatus.BAD_REQUEST);
    return await this.getLeavesWhere(`DATE(date_of_filing) BETWEEN ? AND ?`, [dateFrom, dateTo]);
  }

  private async getLeavesWhere(where: string, params: unknown[]) {
    const leaves = (
      (await this.rawQuery(
        `SELECT 
            leave_application.created_at createdAt, 
            leave_application.updated_at updatedAt, 
            leave_application.deleted_at deletedAt, 
            leave_application_id id,
            abroad,
            date_of_filing dateOfFiling,
            employee_id_fk employeeId,
            ${process.env.HRMS_DB_NAME}get_employee_fullname2(employee_id_fk) employeeName,
            ${process.env.HRMS_DB_NAME}get_employee_fullname2(supervisor_id_fk) supervisorName,
            for_bar_board_review forBarBoardReview,
            date_of_filing dateOfFiling,
            for_masters_completion forMastersCompletion,
            for_monetization forMonetization,
            DATE_FORMAT(hrdm_approval_date, '%Y-%m-%d %H:%i:%s') hrdmApprovalDate,
            hrdm_disapproval_remarks hrdmDisapprovalRemarks,
            DATE_FORMAT(hrmo_approval_date, '%Y-%m-%d %H:%i:%s') hrmoApprovalDate,
            DATE_FORMAT(supervisor_approval_date, '%Y-%m-%d %H:%i:%s') supervisorApprovalDate,
            in_hospital inHospital,
            in_philippines inPhilippines,
            is_terminal_leave isTerminalLeave,
            IF(is_late_filing=1,'true','false') isLateFiling,
            late_filing_justification lateFilingJustification,
            supervisor_id_fk supervisorId,
            reference_no referenceNo,
            study_leave_other studyLeaveOther,
            out_patient outPatient,
            DATE_FORMAT(cancel_date, '%Y-%m-%d %H:%i:%s') cancelDate,
            cancel_reason cancelReason,
            requested_commutation requestedCommutation,
            spl_women splWomen,
            leave_benefits_id_fk leaveBenefitsId,
            leave_name leaveName, leave_types leaveType,
            status 
        FROM leave_application INNER JOIN leave_benefits ON leave_application.leave_benefits_id_fk = leave_benefits_id
        WHERE ${where} ORDER BY date_of_filing DESC;
    `,
        params
      )) as {
        id: string;
        employeeId: string;
        supervisorId: string;
        leaveBenefitsId: LeaveBenefits;
        dateOfFiling: Date;
        inPhilippines: string;
        abroad: string;
        inHospital: string;
        outPatient: string;
        splWomen: string;
        forMastersCompletion: boolean;
        forBarBoardReview: boolean;
        studyLeaveOther: string;
        forMonetization: boolean;
        isTerminalLeave: boolean;
        requestedCommutation: boolean;
        status: LeaveApplicationStatus;
        cancelReason: string;
        cancelDate: Date;
        hrmoApprovalDate: Date;
        hrmoApprovedBy: string;
        supervisorApprovalDate: Date;
        supervisorDisapprovalRemarks: string;
        hrdmApprovalDate: Date;
        hrdmApprovedBy: string;
        hrdmDisapprovalRemarks: string;
        isLateFiling: boolean;
        lateFilingJustification: string;
        referenceNo: string;
        employeeName: string;
        supervisorName: string;
      }[]
    ).map((la) => {
      const { dateOfFiling, cancelDate, ...restOfLeave } = la;
      return {
        isLateFiling: restOfLeave.isLateFiling,
        dateOfFiling: dayjs(dateOfFiling).format('YYYY-MM-DD'),
        cancelDate: cancelDate === null ? null : dayjs(cancelDate).format('YYYY-MM-DD'),
        ...restOfLeave,
      };
    });

    const leavesDetails = await Promise.all(
      leaves.map(async (leave, idx) => {
        const { employeeId, supervisorId, employeeName, supervisorName, leaveBenefitsId, ...rest } = leave;

        const leaveDates = (await this.leaveApplicationDatesService.crud().findAll({
          find: { where: { leaveApplicationId: { id: leave.id } }, select: { leaveDate: true }, order: { leaveDate: 'ASC' } },
        })) as LeaveApplicationDates[];

        const _leaveDates = await Promise.all(
          leaveDates.map(async (leaveDate) => {
            return leaveDate.leaveDate;
          })
        );

        let monetizationDetails = null;

        if (leaveBenefitsId.leaveName === 'Monetization') {
          monetizationDetails = await this.leaveMonetizationService.crud().findOneOrNull({
            find: {
              select: {
                convertedSl: true,
                convertedVl: true,
                id: true,
                leaveApplicationId: { id: true },
                monetizationType: true,
                monetizedAmount: true,
              },
              where: { leaveApplicationId: { id: leave.id } },
            },
          });
        }

        return {
          ...rest,
          ...monetizationDetails,
          id: rest.id,
          employee: { employeeId, employeeName },
          supervisor: { supervisorId, supervisorName },
          leaveDates: _leaveDates,
        };
      })
    );
    return leavesDetails;
  }

  async getLeavesByLeaveApplicationStatus(leaveApplicationStatus: LeaveApplicationStatus) {
    let leaves = (
      (await this.rawQuery(`
      SELECT 
            leave_application.created_at createdAt, 
            leave_application.updated_at updatedAt, 
            leave_application.deleted_at deletedAt, 
            leave_application_id id,
            abroad,
            date_of_filing dateOfFiling,
            employee_id_fk employeeId,
            ${process.env.HRMS_DB_NAME}get_employee_fullname2(employee_id_fk) employeeName,
            ${process.env.HRMS_DB_NAME}get_employee_fullname2(supervisor_id_fk) supervisorName,
            for_bar_board_review forBarBoardReview,
            date_of_filing dateOfFiling,
            for_masters_completion forMastersCompletion,
            for_monetization forMonetization,
            DATE_FORMAT(hrdm_approval_date, '%Y-%m-%d %H:%i:%s') hrdmApprovalDate,
            hrdm_disapproval_remarks hrdmDisapprovalRemarks,
            DATE_FORMAT(hrmo_approval_date, '%Y-%m-%d %H:%i:%s') hrmoApprovalDate,
            DATE_FORMAT(supervisor_approval_date, '%Y-%m-%d %H:%i:%s') supervisorApprovalDate,
            in_hospital inHospital,
            in_philippines inPhilippines,
            is_terminal_leave isTerminalLeave,
            IF(is_late_filing=1,'true','false') isLateFiling,
            late_filing_justification lateFilingJustification,
            supervisor_id_fk supervisorId,
            reference_no referenceNo,
            study_leave_other studyLeaveOther,
            out_patient outPatient,
            DATE_FORMAT(cancel_date, '%Y-%m-%d %H:%i:%s') cancelDate,
            cancel_reason cancelReason,
            requested_commutation requestedCommutation,
            spl_women splWomen,
            leave_benefits_id_fk leaveBenefitsId,
            leave_name leaveName, leave_types leaveType,
            status 
        FROM leave_application INNER JOIN leave_benefits ON leave_application.leave_benefits_id_fk = leave_benefits_id 
      ORDER BY date_of_filing DESC;  
    `)) as HrmoLeaveApplicationListItem[]
    ).map((la) => {
      const { dateOfFiling, cancelDate, ...restOfLeave } = la;
      return {
        dateOfFiling: dayjs(dateOfFiling).format('YYYY-MM-DD'),
        cancelDate: cancelDate === null ? null : dayjs(cancelDate).format('YYYY-MM-DD'),
        ...restOfLeave,
      };
    });

    if (leaveApplicationStatus !== null) {
      leaves = (
        (await this.rawQuery(
          `
        SELECT 
              leave_application.created_at createdAt, 
              leave_application.updated_at updatedAt, 
              leave_application.deleted_at deletedAt, 
              leave_application_id id,
              abroad,
              date_of_filing dateOfFiling,
              employee_id_fk employeeId,
              ${process.env.HRMS_DB_NAME}get_employee_fullname2(employee_id_fk) employeeName,
              ${process.env.HRMS_DB_NAME}get_employee_fullname2(supervisor_id_fk) supervisorName,
              for_bar_board_review forBarBoardReview,
              date_of_filing dateOfFiling,
              for_masters_completion forMastersCompletion,
              for_monetization forMonetization,
              DATE_FORMAT(hrdm_approval_date, '%Y-%m-%d %H:%i:%s') hrdmApprovalDate,
              hrdm_disapproval_remarks hrdmDisapprovalRemarks,
              DATE_FORMAT(hrmo_approval_date, '%Y-%m-%d %H:%i:%s') hrmoApprovalDate,
              DATE_FORMAT(supervisor_approval_date, '%Y-%m-%d %H:%i:%s') supervisorApprovalDate,
              in_hospital inHospital,
              in_philippines inPhilippines,
              is_terminal_leave isTerminalLeave,
              IF(is_late_filing=1,'true','false') isLateFiling,
              late_filing_justification lateFilingJustification,
              supervisor_id_fk supervisorId,
              reference_no referenceNo,
              study_leave_other studyLeaveOther,
              out_patient outPatient,
              DATE_FORMAT(cancel_date, '%Y-%m-%d %H:%i:%s') cancelDate,
              cancel_reason cancelReason,
              requested_commutation requestedCommutation,
              spl_women splWomen,
              leave_benefits_id_fk leaveBenefitsId,
              leave_name leaveName, leave_types leaveType,
              status 
          FROM leave_application INNER JOIN leave_benefits ON leave_application.leave_benefits_id_fk = leave_benefits_id 
          WHERE status = ? 
        ORDER BY date_of_filing DESC;  
      `,
          [leaveApplicationStatus]
        )) as HrmoLeaveApplicationListItem[]
      ).map((la) => {
        const { dateOfFiling, cancelDate, ...restOfLeave } = la;
        return {
          dateOfFiling: dayjs(dateOfFiling).format('YYYY-MM-DD'),
          cancelDate: cancelDate === null ? null : dayjs(cancelDate).format('YYYY-MM-DD'),
          ...restOfLeave,
        };
      });
    }

    const leavesDetails = await Promise.all(
      leaves.map(async (leave, idx) => {
        const { employeeId, supervisorId, employeeName, supervisorName, leaveBenefitsId, leaveName, leaveType, ...rest } = leave;

        const leaveDates = (await this.leaveApplicationDatesService.crud().findAll({
          find: { where: { leaveApplicationId: { id: leave.id } }, select: { leaveDate: true }, order: { leaveDate: 'ASC' } },
        })) as LeaveApplicationDates[];

        const _leaveDates = await Promise.all(
          leaveDates.map(async (leaveDate) => {
            return leaveDate.leaveDate;
          })
        );

        let monetizationDetails = null;

        if (leaveName === 'Monetization') {
          monetizationDetails = await this.leaveMonetizationService.crud().findOneOrNull({
            find: {
              select: {
                convertedSl: true,
                convertedVl: true,
                id: true,
                leaveApplicationId: { id: true },
                monetizationType: true,
                monetizedAmount: true,
              },
              where: { leaveApplicationId: { id: leave.id } },
            },
          });
        }

        return {
          ...rest,
          leaveBenefitsId: leaveBenefitsId,
          leaveName: leaveName,
          ...monetizationDetails,
          id: rest.id,
          employee: { employeeId, employeeName },
          supervisor: { supervisorId, supervisorName },
          leaveDates: _leaveDates,
        };
      })
    );
    return leavesDetails;
  }

  async getApprovedLeavesUnderSupervisor(supervisorId: string) {
    const leaves = <LeaveApplication[]>await this.crud().findAll({
      find: {
        select: {
          id: true,
          abroad: true,
          dateOfFiling: true,
          employeeId: true,
          forBarBoardReview: true,
          forMastersCompletion: true,
          forMonetization: true,
          hrdmApprovalDate: true,
          hrdmDisapprovalRemarks: true,
          referenceNo: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          supervisorDisapprovalRemarks: true,
          inHospital: true,
          inPhilippines: true,
          supervisorId: true,
          studyLeaveOther: true,
          isTerminalLeave: true,
          outPatient: true,
          requestedCommutation: true,
          isLateFiling: true,
          cancelDate: true,
          cancelReason: true,
          splWomen: true,
          leaveBenefitsId: { leaveName: true, leaveType: true },
          status: true,
        },
        relations: { leaveBenefitsId: true },
        where: [{ supervisorId, status: LeaveApplicationStatus.FOR_HRDM_APPROVAL }],
      },
    });

    const leavesDetails = await Promise.all(
      leaves.map(async (leave) => {
        const { employeeId, leaveBenefitsId, ...rest } = leave;
        const employeeSupervisorNames = (await this.client.call<
          string,
          { employeeId: string; supervisorId: string },
          { employeeName: string; supervisorName: string }
        >({
          action: 'send',
          payload: { employeeId, supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        })) as { employeeName: string; supervisorName: string };
        const { employeeName, supervisorName } = employeeSupervisorNames;

        const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
          `
                SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
            `,
          [leave.id]
        );
        return {
          ...rest,
          leaveBenefitsId: leaveBenefitsId.id,
          leaveName: leaveBenefitsId.leaveName,
          leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
          employee: { employeeId, employeeName },
          supervisor: { supervisorId, supervisorName },
        };
      })
    );
    return leavesDetails;
  }

  async getAllLeavesUnderSupervisor(supervisorId: string) {
    const leaves = <LeaveApplication[]>await this.crud().findAll({
      find: {
        select: {
          id: true,
          abroad: true,
          dateOfFiling: true,
          employeeId: true,
          forBarBoardReview: true,
          forMastersCompletion: true,
          forMonetization: true,
          hrdmApprovalDate: true,
          hrdmDisapprovalRemarks: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          supervisorDisapprovalRemarks: true,
          inHospital: true,
          inPhilippines: true,
          supervisorId: true,
          studyLeaveOther: true,
          isTerminalLeave: true,
          referenceNo: true,
          isLateFiling: true,
          outPatient: true,
          cancelDate: true,
          cancelReason: true,
          requestedCommutation: true,
          lateFilingJustification: true,
          splWomen: true,
          leaveBenefitsId: { leaveName: true, leaveType: true },
          status: true,
        },
        relations: { leaveBenefitsId: true },
        // manager approvals: leaves filed in the last 120 days
        where: { supervisorId, dateOfFiling: MoreThanOrEqual(dayjs().subtract(120, 'day').startOf('day').toDate()) },
        order: { status: 'DESC', dateOfFiling: 'DESC' },
      },
    });
    // const approved: LeaveApplication[];
    const disapproved = [];
    const cancelled = [];

    const leavesDetails = await Promise.all(
      leaves.map(async (leave) => {
        const { employeeId, leaveBenefitsId, dateOfFiling, ...rest } = leave;
        const employeeDetails = await this.employeesService.getBasicEmployeeDetailsWithSignature(employeeId);
        const companyId = (await this.employeesService.getBasicEmployeeDetails(employeeId)).companyId;

        const employeeSupervisorNames = (await this.client.call<
          string,
          { employeeId: string; supervisorId: string },
          { employeeName: string; supervisorName: string }
        >({
          action: 'send',
          payload: { employeeId, supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        })) as { employeeName: string; supervisorName: string };
        const { employeeName, supervisorName } = employeeSupervisorNames;

        const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
          `
                SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
            `,
          [leave.id]
        );

        let monetizationDetails = null;
        let terminalLeaveDetails = null;

        if (leaveBenefitsId.leaveName === 'Monetization') monetizationDetails = await this.getFormattedMonetizationDetails(leave.id);
        if (leaveBenefitsId.leaveName === 'Terminal Leave') terminalLeaveDetails = await this.getTerminalLeaveDetails(leave.id);

        return {
          ...rest,
          dateOfFiling: dayjs(dateOfFiling).format('YYYY-MM-DD'),
          leaveBenefitsId: leaveBenefitsId.id,
          leaveName: leaveBenefitsId.leaveName,
          ...terminalLeaveDetails,
          ...monetizationDetails,
          id: rest.id,
          leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
          employee: { employeeId, companyId, employeeName, signatureUrl: employeeDetails.signatureUrl },
          supervisor: { supervisorId, supervisorName },
        };
      })
    );
    return leavesDetails;
  }

  async getDisapprovedCancelledLeavesUnderSupervisor(supervisorId: string) {
    const leaves = <LeaveApplication[]>await this.crud().findAll({
      find: {
        select: {
          id: true,
          abroad: true,
          dateOfFiling: true,
          employeeId: true,
          forBarBoardReview: true,
          forMastersCompletion: true,
          forMonetization: true,
          hrdmApprovalDate: true,
          hrdmDisapprovalRemarks: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          supervisorDisapprovalRemarks: true,
          inHospital: true,
          inPhilippines: true,
          supervisorId: true,
          studyLeaveOther: true,
          isTerminalLeave: true,
          isLateFiling: true,
          referenceNo: true,
          outPatient: true,
          cancelDate: true,
          lateFilingJustification: true,
          cancelReason: true,
          requestedCommutation: true,
          splWomen: true,
          leaveBenefitsId: { leaveName: true, leaveType: true },
          status: true,
        },
        relations: { leaveBenefitsId: true },
        where: [
          { supervisorId, status: LeaveApplicationStatus.CANCELLED },
          { supervisorId, status: LeaveApplicationStatus.DISAPPROVED_BY_SUPERVISOR },
          { supervisorId, status: LeaveApplicationStatus.DISAPPROVED_BY_HRDM },
        ],
      },
    });
    // const approved: LeaveApplication[];
    const disapproved = [];
    const cancelled = [];

    const leavesDetails = await Promise.all(
      leaves.map(async (leave) => {
        const { employeeId, leaveBenefitsId, ...rest } = leave;
        const employeeSupervisorNames = (await this.client.call<
          string,
          { employeeId: string; supervisorId: string },
          { employeeName: string; supervisorName: string }
        >({
          action: 'send',
          payload: { employeeId, supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        })) as { employeeName: string; supervisorName: string };
        const { employeeName, supervisorName } = employeeSupervisorNames;

        const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
          `
                SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
            `,
          [leave.id]
        );

        switch (leave.status) {
          case 'cancelled':
            cancelled.push({
              ...rest,
              leaveBenefitsId: leaveBenefitsId.id,
              leaveName: leaveBenefitsId.leaveName,
              leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
              employee: { employeeId, employeeName },
              supervisor: { supervisorId, supervisorName },
            });
            break;
          default:
            disapproved.push({
              ...rest,
              leaveBenefitsId: leaveBenefitsId.id,
              leaveName: leaveBenefitsId.leaveName,
              leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
              employee: { employeeId, employeeName },
              supervisor: { supervisorId, supervisorName },
            });
            break;
        }
      })
    );
    return { cancelled, disapproved };
  }

  // async getAllLeavesUnderSupervisor(supervisorId: string){
  //   return await this.leaveApplicationDatesService
  // }

  async getLeavesUnderSupervisor(supervisorId: string) {
    const forApproval = await this.getPendingLeavesUnderSupervisor(supervisorId);
    const { cancelled, disapproved } = await this.getDisapprovedCancelledLeavesUnderSupervisor(supervisorId);

    const completed = {
      approved: await this.getApprovedLeavesUnderSupervisor(supervisorId),
      cancelled,
      disapproved,
    };
    return { forApproval, completed };
  }

  async getPendingLeavesUnderSupervisor(supervisorId: string) {
    const leaves = <LeaveApplication[]>await this.crud().findAll({
      find: {
        select: {
          id: true,
          abroad: true,
          dateOfFiling: true,
          employeeId: true,
          forBarBoardReview: true,
          forMastersCompletion: true,
          forMonetization: true,
          hrdmApprovalDate: true,
          hrdmDisapprovalRemarks: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          supervisorDisapprovalRemarks: true,
          inHospital: true,
          inPhilippines: true,
          isTerminalLeave: true,
          referenceNo: true,
          isLateFiling: true,
          outPatient: true,
          requestedCommutation: true,
          supervisorId: true,
          studyLeaveOther: true,
          lateFilingJustification: true,
          cancelDate: true,
          cancelReason: true,
          splWomen: true,
          leaveBenefitsId: { leaveName: true, leaveType: true },
          status: true,
        },
        relations: { leaveBenefitsId: true },
        where: [{ supervisorId, status: LeaveApplicationStatus.FOR_SUPERVISOR_APPROVAL }],
      },
    });

    const leavesDetails = await Promise.all(
      leaves.map(async (leave) => {
        const { employeeId, leaveBenefitsId, ...rest } = leave;
        const employeeSupervisorNames = (await this.client.call<
          string,
          { employeeId: string; supervisorId: string },
          { employeeName: string; supervisorName: string }
        >({
          action: 'send',
          payload: { employeeId, supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        })) as { employeeName: string; supervisorName: string };
        const { employeeName, supervisorName } = employeeSupervisorNames;

        const leaveDates = await this.rawQuery<string, { leaveDate: string }[]>(
          `
                SELECT DATE_FORMAT(leave_date,'%Y-%m-%d') leaveDate FROM leave_application_dates WHERE leave_application_id_fk = ? ORDER BY leave_date ASC; 
            `,
          [leave.id]
        );
        return {
          ...rest,
          leaveBenefitsId: leaveBenefitsId.id,
          leaveName: leaveBenefitsId.leaveName,
          leaveDates: await Promise.all(leaveDates.map(async (leaveDateItem) => leaveDateItem.leaveDate)),
          employee: { employeeId, employeeName },
          supervisor: { supervisorId, supervisorName },
          details: (await this.getLeaveApplicationDetails(rest.id, employeeId)).leaveApplicationDetails,
        };
      })
    );
    return leavesDetails;
  }
}
