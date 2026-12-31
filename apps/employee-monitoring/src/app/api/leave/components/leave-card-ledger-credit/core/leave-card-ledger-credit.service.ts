import { ExclusiveJob } from '../../../../../utils/exclusive-job.decorator';
import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { CreateLeaveCardLedgerCreditDto, LeaveBenefits, LeaveBenefitsIds, LeaveCardLedgerCredit, LeaveCreditEarnings } from '@gscwd-api/models';
import { LeaveLedger } from '@gscwd-api/utils';
import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import dayjs = require('dayjs');
import { DataSource, EntityManager } from 'typeorm';
import { EmployeesService } from '../../../../employees/core/employees.service';
import { LeaveCreditEarningsService } from '../../leave-credit-earnings/core/leave-credit-earnings.service';
import { daysServedInMonth, monthlyLeaveEarning } from '../../../core/utils/leave-earning.util';

@Injectable()
export class LeaveCardLedgerCreditService extends CrudHelper<LeaveCardLedgerCredit> {
  constructor(
    private readonly crudService: CrudService<LeaveCardLedgerCredit>,
    private readonly employeeService: EmployeesService,
    private readonly leaveCreditEarnings: LeaveCreditEarningsService,
    private readonly dataSource: DataSource
  ) {
    super(crudService);
  }

  async addLeaveCardLedgerCreditTransaction(leaveCardLedgerCreditDto: CreateLeaveCardLedgerCreditDto, entityManager: EntityManager) {
    const leaveCardLedgerCredit = await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
      dto: leaveCardLedgerCreditDto,
      onError: () => new InternalServerErrorException(),
    });
  }

  @Cron('0 0 0 1 1 *')
  @ExclusiveJob('leave-ledger-credit:creditRecurringLeaves')
  async creditRecurringLeaves() {
    const employees = await this.employeeService.getAllActivePermanentEmployeeIds();
    //select all cumulative and val
    const leaveBenefits = (await this.rawQuery(
      `SELECT leave_benefits_id leaveBenefitsId, accumulated_credits accumulatedCredits 
          FROM employee_monitoring.leave_benefits 
       WHERE credit_distribution = 'yearly' AND leave_types = 'recurring' AND deleted_at IS NULL;`
    )) as { leaveBenefitsId: LeaveBenefits; accumulatedCredits: string }[];

    const monthNow = dayjs().month() + 1;
    const creditDate = dayjs(dayjs().year() + '-01' + '-01').toDate();

    const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
      const credits = await Promise.all(
        employees.map(async (employee) => {
          const { employeeId } = employee;
          const createdAt = dayjs(
            //dayjs().year() + '-01-01 ' + dayjs().add(2, 'hours').hour() + ':' + dayjs().minute() + ':' + dayjs().second()
            dayjs().year() + '-01-01 ' + '02' + ':' + dayjs().minute() + ':' + dayjs().second()
          ).toDate();
          const leaveCredits = await Promise.all(
            leaveBenefits.map(async (leaveBenefit) => {
              // already credited this year (re-run / catch-up): skip
              const [{ n }] = await entityManager.query(
                `SELECT COUNT(*) n FROM leave_credit_earnings
                  WHERE employee_id_fk = ? AND leave_benefits_id_fk = ? AND credit_date = ? AND deleted_at IS NULL
                    AND COALESCE(remarks, '') <> 'Beginning Balance';`,
                [employeeId, leaveBenefit.leaveBenefitsId, dayjs(creditDate).format('YYYY-MM-DD')]
              );
              if (Number(n) > 0) return null;
              const leaveCreditEarning = await this.leaveCreditEarnings.addLeaveCreditEarningsTransaction(
                {
                  createdAt,
                  employeeId,
                  creditDate,
                  creditValue: parseFloat(leaveBenefit.accumulatedCredits),
                  leaveBenefitsId: leaveBenefit.leaveBenefitsId,
                  remarks: '',
                },
                entityManager
              );

              const leaveCardLedgerCredit = await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
                dto: {
                  createdAt,
                  leaveCreditEarningId: leaveCreditEarning,
                },
              });
              return { leaveCreditEarning, leaveCardLedgerCredit };
            })
          );
          return leaveCredits;
        })
      );
    });
    console.log('Annual Leave Credit Earnings Addition executed');
  }

  /**
   * Jan 1, 12:20 AM. It used to run Dec 31 at 23:57, the same minute as the December VL/SL credit
   * (creditCumulativeLeavesManuallyCron), so the 2027 Beginning Balance was read before the Dec 31 credits were posted
   * and left them out. Now it first makes sure December is credited (skips employees already credited), then opens the year.
   */
  @Cron('0 20 0 1 1 *')
  @ExclusiveJob('leave-ledger-credit:creditBeginningBalance')
  async creditBeginningBalance() {
    const ending = dayjs().month() === 11 ? dayjs() : dayjs().subtract(1, 'year');
    await this.creditCumulativeLeavesManually(ending.endOf('year').startOf('day').toDate());
    const employees = await this.employeeService.getAllActivePermanentEmployeeIds();
    const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
      const credits = await Promise.all(
        employees.map(async (employee, idx) => {
          const { employeeId, companyId } = employee;
          // runs Dec 31 23:57: closes the ending year and opens the next one (also correct if run in January)
          const previousYear = dayjs().month() === 11 ? dayjs().year() : dayjs().year() - 1;
          const newYear = previousYear + 1;
          const [{ n: alreadyOpened }] = await entityManager.query(
            `SELECT COUNT(*) n FROM leave_credit_earnings WHERE employee_id_fk = ? AND credit_date = ? AND remarks = 'Beginning Balance' AND deleted_at IS NULL;`,
            [employeeId, `${newYear}-01-01`]
          );
          if (Number(alreadyOpened) > 0) return;
          const employeeLeaveLedger = (
            await this.rawQuery(`CALL sp_get_employee_ledger(?,?,?)`, [employeeId, companyId, previousYear])
          )[0] as LeaveLedger[];

          const beginningBalance = employeeLeaveLedger[employeeLeaveLedger.length - 1];

          try {
            const {
              sickLeaveBalance,
              vacationLeaveBalance,
              specialPrivilegeLeaveBalance: _specialPrivilegeLeaveBalance,
              wellnessLeaveBalance: _wellnessLeaveBalance,
            } = beginningBalance;

            const specialPrivilegeLeaveBalance = _specialPrivilegeLeaveBalance ?? 0;
            const wellnessLeaveBalance = _wellnessLeaveBalance ?? 0;

            const leaveBenefits = (
              await this.rawQuery<string, LeaveBenefitsIds[]>(`SELECT 
              (SELECT leave_benefits_id FROM leave_benefits WHERE leave_name = 'Forced Leave' AND deleted_at IS NULL LIMIT 1) forcedLeaveId, 
              (SELECT leave_benefits_id FROM leave_benefits WHERE leave_name = 'Sick Leave' AND deleted_at IS NULL LIMIT 1) sickLeaveId, 
              (SELECT leave_benefits_id FROM leave_benefits WHERE leave_name = 'Vacation Leave' AND deleted_at IS NULL LIMIT 1) vacationLeaveId,
              (SELECT leave_benefits_id FROM leave_benefits WHERE leave_name = 'Special Privilege Leave' AND deleted_at IS NULL LIMIT 1) specialPrivilegeLeaveId,
              (SELECT leave_benefits_id FROM leave_benefits WHERE leave_name = 'Wellness Leave' AND deleted_at IS NULL LIMIT 1) wellnessLeaveId;
            `)
            )[0];

            const { forcedLeaveId, sickLeaveId, vacationLeaveId, specialPrivilegeLeaveId, wellnessLeaveId } = leaveBenefits;
            const creditDate = dayjs(`${newYear}-01-01`).toDate();
            const createdAt = dayjs(`${newYear}-01-01 00:00:00`).toDate();

            const forcedLeaveCredit = await this.leaveCreditEarnings
              .crud()
              .transact<LeaveCreditEarnings>(entityManager)
              .create({
                dto: {
                  createdAt,
                  leaveBenefitsId: forcedLeaveId,
                  employeeId,
                  // unused FL is forfeited on Dec 7; the yearly 5 is credited by creditRecurringLeaves (Jan 1)
                  creditValue: 0,
                  creditDate,
                  remarks: 'Beginning Balance',
                },
                onError: () => new InternalServerErrorException(),
              });

            await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
              dto: {
                createdAt,
                leaveCreditEarningId: forcedLeaveCredit,
              },
            });

            const specialLeavePrivilegeCredit = await this.leaveCreditEarnings
              .crud()
              .transact<LeaveCreditEarnings>(entityManager)
              .create({
                dto: {
                  createdAt,
                  leaveBenefitsId: specialPrivilegeLeaveId,
                  employeeId,
                  // carry-over only (forfeited Jan 7); the yearly 3 is credited by creditRecurringLeaves (Jan 1)
                  creditValue: parseFloat(specialPrivilegeLeaveBalance.toString()),
                  creditDate,
                  remarks: 'Beginning Balance',
                },
                onError: () => new InternalServerErrorException(),
              });

            await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
              dto: {
                createdAt,
                leaveCreditEarningId: specialLeavePrivilegeCredit,
              },
            });

            const wellnessLeaveCredit = await this.leaveCreditEarnings
              .crud()
              .transact<LeaveCreditEarnings>(entityManager)
              .create({
                dto: {
                  createdAt,
                  leaveBenefitsId: wellnessLeaveId,
                  employeeId,
                  // unused WL is forfeited on Dec 7; the yearly 5 is credited by creditRecurringLeaves (Jan 1)
                  creditValue: 0,
                  creditDate,
                  remarks: 'Beginning Balance',
                },
                onError: () => new InternalServerErrorException(),
              });

            await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
              dto: {
                createdAt,
                leaveCreditEarningId: wellnessLeaveCredit,
              },
            });

            const sickLeaveCredit = await this.leaveCreditEarnings
              .crud()
              .transact<LeaveCreditEarnings>(entityManager)
              .create({
                dto: {
                  createdAt,
                  leaveBenefitsId: sickLeaveId,
                  employeeId,
                  creditValue: sickLeaveBalance,
                  creditDate,
                  remarks: 'Beginning Balance',
                },
                onError: () => new InternalServerErrorException(),
              });

            await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
              dto: {
                createdAt,
                leaveCreditEarningId: sickLeaveCredit,
              },
            });

            const vacationLeaveCredit = await this.leaveCreditEarnings
              .crud()
              .transact<LeaveCreditEarnings>(entityManager)
              .create({
                dto: {
                  createdAt,
                  leaveBenefitsId: vacationLeaveId,
                  employeeId,
                  creditValue: vacationLeaveBalance,
                  creditDate,
                  remarks: 'Beginning Balance',
                },
                onError: () => new InternalServerErrorException(),
              });

            await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
              dto: {
                createdAt,
                leaveCreditEarningId: vacationLeaveCredit,
              },
            });

            // const specialLeaveBenefitCredit = await this.leaveCreditEarnings
            //   .crud()
            //   .transact<LeaveCreditEarnings>(entityManager)
            //   .create({
            //     dto: {
            //       createdAt,
            //       employeeId,
            //       creditDate,
            //       creditValue: specialLeaveBenefitBalance,
            //       remarks: 'Beginning Balance',
            //     },
            //   });

            // await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
            //   dto: {
            //     createdAt,
            //     leaveCreditEarningId: specialLeaveBenefitCredit,
            //   },
            // });
          } catch (error) {
            console.log(error);
          }
        })
      );
    });
  }

  async creditCumulativeLeaves() {
    const employees = await this.employeeService.getAllActivePermanentEmployeeIds();
    //select all cumulative and val
    const leaveBenefits = (await this.rawQuery(
      `SELECT leave_benefits_id leaveBenefitsId, accumulated_credits accumulatedCredits 
          FROM employee_monitoring.leave_benefits 
       WHERE credit_distribution = 'monthly' AND leave_types = 'cumulative';`
    )) as { leaveBenefitsId: LeaveBenefits; accumulatedCredits: string }[];
    const creditDate = dayjs(dayjs().year() + '-01-01').toDate();

    const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
      const credits = await Promise.all(
        employees.map(async (employee) => {
          const { employeeId } = employee;
          const createdAt = dayjs(
            dayjs().add(0, 'year').year() + '-03-01 ' + dayjs().add(2, 'hours').hour() + ':' + dayjs().minute() + ':' + dayjs().second()
          ).toDate();
          const leaveCredits = await Promise.all(
            leaveBenefits.map(async (leaveBenefit) => {
              const leaveCreditEarning = await this.leaveCreditEarnings.addLeaveCreditEarningsTransaction(
                {
                  createdAt,
                  employeeId,
                  creditDate,
                  creditValue: parseFloat(leaveBenefit.accumulatedCredits),
                  leaveBenefitsId: leaveBenefit.leaveBenefitsId,
                  remarks: '',
                },
                entityManager
              );

              const leaveCardLedgerCredit = await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
                dto: {
                  createdAt,
                  leaveCreditEarningId: leaveCreditEarning,
                },
              });
              return { leaveCreditEarning, leaveCardLedgerCredit };
            })
          );
          return leaveCredits;
        })
      );
    });
    console.log('Monthly Leave Credit Earnings Addition executed');
  }

  /**
   * One-time repair: sets the VL / SL / SPL Beginning Balance of `year` (dated Jan 1) to the ending balance of the
   * previous year's ledger (sp_get_employee_ledger). apply=false only lists the differences.
   */
  async repairBeginningBalance(year: number, apply: boolean) {
    const previousYear = year - 1;
    const employees = await this.employeeService.getAllActivePermanentEmployeeIds();
    const changes: {
      employeeId: string;
      companyId: string;
      leave: string;
      beginningBalance: number;
      previousYearEnding: number;
    }[] = [];
    for (const { employeeId, companyId } of employees) {
      const rows = (await this.rawQuery(
        `SELECT lce.leave_credit_earnings_id id, lb.leave_name leaveName, lce.credit_value creditValue
           FROM leave_credit_earnings lce INNER JOIN leave_benefits lb ON lb.leave_benefits_id = lce.leave_benefits_id_fk
          WHERE lce.employee_id_fk = ? AND lce.credit_date = ? AND lce.remarks = 'Beginning Balance' AND lce.deleted_at IS NULL
            AND lb.leave_name IN ('Vacation Leave', 'Sick Leave', 'Special Privilege Leave');`,
        [employeeId, `${year}-01-01`]
      )) as { id: string; leaveName: string; creditValue: string }[];
      if (rows.length === 0) continue;
      const ledger = (await this.rawQuery(`CALL sp_get_employee_ledger(?,?,?)`, [employeeId, companyId, previousYear]))[0] as LeaveLedger[];
      const last = ledger?.[ledger.length - 1];
      if (!last) continue;
      const ending: Record<string, number> = {
        'Vacation Leave': Number(last.vacationLeaveBalance ?? 0),
        'Sick Leave': Number(last.sickLeaveBalance ?? 0),
        'Special Privilege Leave': Number(last.specialPrivilegeLeaveBalance ?? 0),
      };
      for (const r of rows) {
        const target = Math.round(ending[r.leaveName] * 1000) / 1000;
        const current = Math.round(Number(r.creditValue) * 1000) / 1000;
        if (Math.abs(target - current) < 0.0005) continue;
        changes.push({ employeeId, companyId, leave: r.leaveName, beginningBalance: current, previousYearEnding: target });
        if (apply) await this.rawQuery(`UPDATE leave_credit_earnings SET credit_value = ? WHERE leave_credit_earnings_id = ?;`, [target, r.id]);
      }
    }
    return { year, applied: apply, employeesChecked: employees.length, changes };
  }

  @Cron('0 57 23 28-31 * *')
  @ExclusiveJob('leave-ledger-credit:creditCumulativeLeavesManuallyCron')
  async creditCumulativeLeavesManuallyCron() {
    if (dayjs().format('YYYY-MM-DD') === dayjs().endOf('month').format('YYYY-MM-DD'))
      return await this.creditCumulativeLeavesManually(dayjs().startOf('day').toDate());
  }

  /**
   * Catch-up: the month-end run happens once at 23:57 on the last day. If the API was down or restarting
   * then (deploy, PM2 restart) or the run failed, nobody got the month's VL/SL. On the 1st-5th at 06:30 this
   * credits last month's end for every employee who still has no VL/SL earning on that date
   * (creditCumulativeLeavesManually skips employees already credited, so it never doubles).
   */
  @Cron('0 30 6 1-5 * *')
  @ExclusiveJob('leave-ledger-credit:creditCumulativeLeavesCatchUpCron')
  async creditCumulativeLeavesCatchUpCron() {
    const previousMonthEnd = dayjs().subtract(1, 'month').endOf('month').startOf('day').toDate();
    return await this.creditCumulativeLeavesManually(previousMonthEnd);
  }

  /** employeeId|leaveBenefitsId pairs that already have the regular monthly VL/SL earning on `creditDate`. */
  private async getMonthlyCreditsAlreadyPosted(creditDate: string): Promise<Set<string>> {
    const rows = (await this.rawQuery(
      `SELECT lce.employee_id_fk employeeId, lce.leave_benefits_id_fk leaveBenefitsId
         FROM leave_credit_earnings lce
        INNER JOIN leave_benefits lb ON lb.leave_benefits_id = lce.leave_benefits_id_fk
        WHERE lce.credit_date = ? AND lce.deleted_at IS NULL AND COALESCE(lce.remarks, '') = ''
          AND lb.credit_distribution = 'monthly' AND lb.leave_types = 'cumulative';`,
      [creditDate]
    )) as { employeeId: string; leaveBenefitsId: string }[];
    return new Set(rows.map((r) => `${r.employeeId}|${r.leaveBenefitsId}`));
  }

  /** Remarks of the zero-value VL entry that marks the end of an inactive employee's leave ledger. */
  static readonly END_OF_LEDGER_REMARKS = 'End of Leave Ledger';

  /**
   * Employees whose latest nosi_nosa record is 'inactive' with an effectivity date on or before `day`
   * (resigned, retired, deceased, ...). They no longer earn monthly leave credits.
   */
  async getInactiveNosiNosaEmployees(day: Date): Promise<{ employeeId: string; effectivityDate: string; inactiveReason: string | null }[]> {
    return await this.rawQuery(
      `SELECT nn.employee_id_fk employeeId, DATE_FORMAT(nn.effectivity_date,'%Y-%m-%d') effectivityDate, nn.inactive_reason inactiveReason
         FROM ${process.env.HRMS_DB_NAME}nosi_nosa nn
        WHERE nn.status = 'inactive' AND nn.effectivity_date <= ?
          AND nn.effectivity_date = (SELECT MAX(nn2.effectivity_date) FROM ${process.env.HRMS_DB_NAME}nosi_nosa nn2 WHERE nn2.employee_id_fk = nn.employee_id_fk);`,
      [dayjs(day).format('YYYY-MM-DD')]
    );
  }

  /**
   * Earliest effectivity of a Permanent / Casual NOSI/NOSA per employee (start of leave earning).
   * Job Order periods before it don't earn. Employees who already earned VL/SL before that date are left out (whole months).
   */
  async getServiceStartDates(): Promise<Map<string, string>> {
    const rows = (await this.dataSource.query(
      `SELECT nn.employee_id_fk employeeId, DATE_FORMAT(MIN(nn.effectivity_date),'%Y-%m-%d') startDate
         FROM ${process.env.HRMS_DB_NAME}nosi_nosa nn
        INNER JOIN ${process.env.HRMS_DB_NAME}plantilla_positions pp ON pp._id = nn.position_id_fk
        WHERE pp.nature_of_appointment IN ('permanent','casual') AND nn.status <> 'inactive'
        GROUP BY nn.employee_id_fk
       HAVING NOT EXISTS (
         -- already earning before that date (older appointments not encoded in NOSI/NOSA): not a new employee
         SELECT 1 FROM leave_credit_earnings lce
          INNER JOIN leave_benefits lb ON lb.leave_benefits_id = lce.leave_benefits_id_fk
          WHERE lce.employee_id_fk = nn.employee_id_fk AND lce.deleted_at IS NULL
            AND lb.credit_distribution = 'monthly' AND lb.leave_types = 'cumulative'
            AND lce.credit_value > 0 AND lce.credit_date < MIN(nn.effectivity_date));`
    )) as { employeeId: string; startDate: string }[];
    return new Map(rows.map((r) => [r.employeeId, r.startDate]));
  }

  /** One zero-value Vacation Leave entry on the effectivity date that marks the end of the ledger (once per employee). */
  async addEndOfLedgerEntries(inactive: { employeeId: string; effectivityDate: string; inactiveReason: string | null }[]) {
    if (inactive.length === 0) return 0;
    const vl = (
      await this.rawQuery(
        `SELECT leave_benefits_id leaveBenefitsId FROM leave_benefits WHERE leave_name = 'Vacation Leave' AND deleted_at IS NULL LIMIT 1;`
      )
    )[0] as { leaveBenefitsId: LeaveBenefits };
    let created = 0;
    for (const { employeeId, effectivityDate, inactiveReason } of inactive) {
      const exists = (await this.rawQuery(
        `SELECT COUNT(*) cnt FROM leave_credit_earnings WHERE employee_id_fk = ? AND remarks LIKE CONCAT(?, '%');`,
        [employeeId, LeaveCardLedgerCreditService.END_OF_LEDGER_REMARKS]
      )) as { cnt: string }[];
      if (Number(exists[0].cnt) > 0) continue;

      const reason = (inactiveReason ?? 'inactive').replace(/_/g, ' ');
      const createdAt = dayjs(effectivityDate).hour(23).minute(59).toDate();
      await this.dataSource.transaction(async (entityManager: EntityManager) => {
        const leaveCreditEarning = await this.leaveCreditEarnings.addLeaveCreditEarningsTransaction(
          {
            createdAt,
            employeeId,
            creditDate: dayjs(effectivityDate).toDate(),
            creditValue: 0,
            leaveBenefitsId: vl.leaveBenefitsId,
            remarks: `${LeaveCardLedgerCreditService.END_OF_LEDGER_REMARKS} | ${reason} effective ${effectivityDate}`,
          },
          entityManager
        );
        await this.crudService
          .transact<LeaveCardLedgerCredit>(entityManager)
          .create({ dto: { createdAt, leaveCreditEarningId: leaveCreditEarning } });
      });
      created += 1;
    }
    return created;
  }

  async creditCumulativeLeavesManually(day: Date) {
    try {
      // inactive (nosi_nosa) employees stop earning; their ledger gets an end entry instead
      const inactive = await this.getInactiveNosiNosaEmployees(day);
      const inactiveIds = new Set(inactive.map((i) => i.employeeId));
      await this.addEndOfLedgerEntries(inactive);
      const employees = (await this.employeeService.getAllActivePermanentEmployeeIds()).filter((e) => !inactiveIds.has(e.employeeId));
      // never credit the same month twice (manual re-run, catch-up after a partial run)
      const alreadyPosted = await this.getMonthlyCreditsAlreadyPosted(dayjs(day).format('YYYY-MM-DD'));

      const leaveBenefits = (await this.rawQuery(
        `SELECT leave_benefits_id leaveBenefitsId, accumulated_credits accumulatedCredits 
            FROM employee_monitoring.leave_benefits 
         WHERE credit_distribution = 'monthly' AND leave_types = 'cumulative' AND deleted_at IS NULL;`
      )) as { leaveBenefitsId: LeaveBenefits; accumulatedCredits: string }[];
      const creditDate = dayjs(day).toDate();
      // first Permanent / Casual appointment: a new employee's first month is earned by days (Table II)
      const serviceStarts = await this.getServiceStartDates();

      const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
        const credits = await Promise.all(
          employees.map(async (employee) => {
            const { employeeId } = employee;
            // same day as the credit date (23:57): the ledger dates VL credits by created_at, SL by credit_date
            const createdAt = dayjs(day).startOf('day').hour(23).minute(57).toDate();
            const leaveCredits = await Promise.all(
              leaveBenefits.map(async (leaveBenefit) => {
                const leaveBenefitsId =
                  (leaveBenefit.leaveBenefitsId as unknown as { id?: string })?.id ?? (leaveBenefit.leaveBenefitsId as unknown as string);
                if (alreadyPosted.has(`${employeeId}|${leaveBenefitsId}`)) return null;
                const monthYear = dayjs(day).format('YYYY-MM');

                const lwopsForTheMonth = (await this.rawQuery(
                  `
                    -- one row per LWOP application approved by HRDM this month (SUM(DISTINCT) used to merge applications with the same day count)
                    SELECT SUM(get_num_of_leave_days_by_year_month_hrdm_approval_date(la.leave_application_id, ?)) noOfDays
                    FROM leave_application la
                      INNER JOIN leave_benefits lb ON la.leave_benefits_id_fk = lb.leave_benefits_id
                    WHERE la.employee_id_fk = ?
                    AND lb.leave_name = 'Leave Without Pay' AND la.hrdm_approval_date IS NOT NULL
                    AND DATE_FORMAT(la.hrdm_approval_date,'%Y-%m') = ?
                    AND la.status = 'approved'
                    AND EXISTS (SELECT 1 FROM leave_application_dates lad WHERE lad.leave_application_id_fk = la.leave_application_id AND lad.status = 'approved');
                  `,
                  [monthYear, employeeId, monthYear]
                )) as { noOfDays: string }[];

                let lwopValue = 0;

                let rehabValue = parseFloat(
                  (await this.rawQuery(`CALL get_rehabilitation_leaves_count_by_year_month(?,?);`, [monthYear, employeeId]))[0][0].rehabCount
                );

                rehabValue = rehabValue * 0.041666666666667;

                const lwopDays = lwopsForTheMonth[0].noOfDays === null ? '0' : lwopsForTheMonth[0].noOfDays;

                if (lwopsForTheMonth.length > 0) lwopValue = parseFloat(lwopDays) * 0.041666666666667;

                // Table I (whole month 1.250), Table II (first month by calendar days, max 30), Table III (LWOP / rehab days),
                // rounded to 3 decimals like the CSC tables
                const served = daysServedInMonth(day, serviceStarts.get(employeeId));
                if (served.days <= 0) return null; // appointment starts after this month
                const deductedDays = (rehabValue + lwopValue) / 0.041666666666667;
                const creditValue = monthlyLeaveEarning(parseFloat(leaveBenefit.accumulatedCredits), served, deductedDays);
                const remarks = served.wholeMonth ? '' : `First month: ${Math.min(served.days, 30)} day(s) of service`;

                const leaveCreditEarning = await this.leaveCreditEarnings.addLeaveCreditEarningsTransaction(
                  {
                    createdAt,
                    employeeId,
                    creditDate,
                    creditValue,
                    leaveBenefitsId: leaveBenefit.leaveBenefitsId,
                    remarks,
                  },
                  entityManager
                );

                const leaveCardLedgerCredit = await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
                  dto: {
                    createdAt,
                    leaveCreditEarningId: leaveCreditEarning,
                  },
                });
                return { leaveCreditEarning, leaveCardLedgerCredit };
              })
            );
            return leaveCredits;
          })
        );
        return credits.flat();
      });
      const posted = result.flat().filter((c) => c !== null).length;
      const message = `Monthly Leave Credit Earnings ${dayjs(day).format('YYYY-MM-DD')}: ${posted} credits posted for ${
        employees.length
      } employees (${alreadyPosted.size} already posted)`;
      Logger.log(message, 'LeaveCardLedgerCredit');
      return message;
    } catch (error) {
      // the whole month is in one transaction: nothing was posted; the catch-up job retries on the 1st-5th
      Logger.error(
        `Monthly Leave Credit Earnings ${dayjs(day).format('YYYY-MM-DD')} FAILED: ${error?.message}`,
        error?.stack,
        'LeaveCardLedgerCredit'
      );
      throw error;
    }
  }

  async creditWellnessLeave(date: Date, creditValue: number) {
    const employees = await this.employeeService.getAllPermanentEmployeeIds();
    const { leaveBenefitsId } = (
      await this.rawQuery(
        `SELECT leave_benefits_id leaveBenefitsId, accumulated_credits accumulatedCredits 
          FROM employee_monitoring.leave_benefits 
       WHERE leave_name = 'Wellness Leave' AND deleted_at IS NULL;`
      )
    )[0] as { leaveBenefitsId: LeaveBenefits; accumulatedCredits: string };

    const creditDate = dayjs(date).toDate();

    const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
      const credits = await Promise.all(
        employees.map(async (employee) => {
          const { employeeId } = employee;

          const leaveCreditEarning = await this.leaveCreditEarnings.addLeaveCreditEarningsTransaction(
            {
              createdAt: creditDate,
              employeeId,
              creditDate,
              creditValue,
              leaveBenefitsId,
              remarks: '',
            },
            entityManager
          );

          const leaveCardLedgerCredit = await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
            dto: {
              createdAt: creditDate,
              leaveCreditEarningId: leaveCreditEarning,
            },
          });
          return { leaveCreditEarning, leaveCardLedgerCredit };
        })
      );
    });
    console.log('Wellness Leave Credit Earnings Addition executed');
    return 'Wellness Leave Credit Earnings Addition executed';
  }

  async creditCumulativeLeavesManuallyWithValue(day: Date, creditValue: number) {
    const employees = await this.employeeService.getAllPermanentEmployeeIds();
    //select all cumulative and val
    const leaveBenefits = (await this.rawQuery(
      `SELECT leave_benefits_id leaveBenefitsId, accumulated_credits accumulatedCredits 
          FROM employee_monitoring.leave_benefits 
       WHERE credit_distribution = 'monthly' AND leave_types = 'cumulative' AND deleted_at IS NULL;`
    )) as { leaveBenefitsId: LeaveBenefits; accumulatedCredits: string }[];
    const creditDate = dayjs(day).toDate();

    const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
      const credits = await Promise.all(
        employees.map(async (employee) => {
          const { employeeId } = employee;
          const createdAt = dayjs(day).add(5, 'hour').toDate();
          const leaveCredits = await Promise.all(
            leaveBenefits.map(async (leaveBenefit) => {
              const leaveCreditEarning = await this.leaveCreditEarnings.addLeaveCreditEarningsTransaction(
                {
                  createdAt,
                  employeeId,
                  creditDate,
                  creditValue,
                  leaveBenefitsId: leaveBenefit.leaveBenefitsId,
                  remarks: '',
                },
                entityManager
              );

              const leaveCardLedgerCredit = await this.crudService.transact<LeaveCardLedgerCredit>(entityManager).create({
                dto: {
                  createdAt,
                  leaveCreditEarningId: leaveCreditEarning,
                },
              });
              return { leaveCreditEarning, leaveCardLedgerCredit };
            })
          );
          return leaveCredits;
        })
      );
    });
    console.log('Monthly Leave Credit Earnings Addition executed');
    return 'Monthly Leave Credit Earnings Addition executed';
  }
}
