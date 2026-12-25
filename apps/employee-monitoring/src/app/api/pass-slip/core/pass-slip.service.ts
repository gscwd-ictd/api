import { ExclusiveJob } from '../../../utils/exclusive-job.decorator';
import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { HttpException, HttpStatus, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import {
  HrUpdatePassSlipTimeRecordDto,
  PassSlip,
  PassSlipApproval,
  PassSlipDto,
  PassSlipHrCancellationDto,
  UpdatePassSlipTimeRecordDto,
} from '@gscwd-api/models';
import { PassSlipApprovalService } from '../components/approval/core/pass-slip-approval.service';
import { MicroserviceClient } from '@gscwd-api/microservices';
import {
  abbreviate,
  LeaveLedger,
  NatureOfBusiness,
  ObTransportation,
  PassSlipApprovalStatus,
  PassSlipForDispute,
  PassSlipForLedger,
} from '@gscwd-api/utils';
import { Between, DataSource, IsNull, Not } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import dayjs = require('dayjs');
import { LeaveCardLedgerDebitService } from '../../leave/components/leave-card-ledger-debit/core/leave-card-ledger-debit.service';
import { EmployeesService } from '../../employees/core/employees.service';
import { OfficerOfTheDayService } from '../../officer-of-the-day/core/officer-of-the-day.service';
import { EmployeeScheduleService } from '../../daily-time-record/components/employee-schedule/core/employee-schedule.service';
import { DailyTimeRecordService } from '../../daily-time-record/core/daily-time-record.service';
import {
  computeDeductibleMinutes,
  computeUsedMinutes,
  DTR_EARLY_OUT_DEBIT_ON_DATE_SQL,
  minutesToCredits,
  quarterStart,
  ScheduleWindow,
  neverCameBack,
  sickLeaveBalanceAsOf,
  toMinutes,
} from './pass-slip-deduction.util';

@Injectable()
export class PassSlipService extends CrudHelper<PassSlip> {
  constructor(
    private readonly crudService: CrudService<PassSlip>,
    private readonly passSlipApprovalService: PassSlipApprovalService,
    private readonly leaveCardLedgerDebitService: LeaveCardLedgerDebitService,
    private readonly client: MicroserviceClient,
    private readonly employeeService: EmployeesService,
    private readonly officerOfTheDayService: OfficerOfTheDayService,
    private readonly employeeScheduleService: EmployeeScheduleService,
    private readonly dailyTimeRecordService: DailyTimeRecordService,
    private readonly dataSource: DataSource
  ) {
    super(crudService);
  }

  async addPassSlip(passSlipDto: PassSlipDto) {
    const { natureOfBusiness } = passSlipDto;
    const passSlip = await this.dataSource.transaction(async (transactionEntityManager) => {
      const { approval, supervisorId, isMedical, ...rest } = passSlipDto;
      let status = PassSlipApprovalStatus.FOR_SUPERVISOR_APPROVAL;

      const passSlipResult = await transactionEntityManager.getRepository(PassSlip).save({ ...rest, isMedical, dateOfApplication: dayjs().toDate() });
      // Official Business and Wellness Pass go to HRMO first, then the supervisor
      if (natureOfBusiness === NatureOfBusiness.OFFICIAL_BUSINESS || natureOfBusiness === NatureOfBusiness.WELLNESS_PASS)
        status = PassSlipApprovalStatus.FOR_HRMO_APPROVAL;

      const approvalResult = await transactionEntityManager.getRepository(PassSlipApproval).save({
        passSlipId: passSlipResult,
        supervisorId,
        ...approval,
        status,
      });
      return { passSlipResult, approvalResult };
    });
    return passSlip;
  }

  async getPassSlipsForDispute(employeeId: string) {
    const passSlips = (await this.passSlipApprovalService.rawQuery(
      `SELECT ps.pass_slip_id passSlipId,
              psa.supervisor_id_fk supervisorId, 
              psa.status status,
              ps.employee_id_fk employeeId, 
              ps.time_out timeOut,
              ps.time_in timeIn 
      FROM pass_slip_approval psa 
      INNER JOIN pass_slip ps ON ps.pass_slip_id = psa.pass_slip_id_fk 
      WHERE 
      ((ps.time_in IS NOT NULL AND ps.time_out IS NOT NULL) 
        OR 
      (ps.time_in IS NULL AND ps.time_out IS NOT NULL))
      AND ps.employee_id_fk = ? AND status = ?;`,
      [employeeId, PassSlipApprovalStatus.APPROVED]
    )) as PassSlipForDispute[];

    const passSlipDetails = await Promise.all(
      passSlips.map(async (passSlip) => {
        const names = await this.getSupervisorAndEmployeeNames(passSlip.employeeId, passSlip.supervisorId);

        const assignment = await this.getEmployeeAssignment(passSlip.employeeId);

        const { passSlipId, ...restOfPassSlip } = passSlip;
        return { ...restOfPassSlip, passSlipId, ...names, assignmentName: assignment.assignment.name };
      })
    );
    return passSlipDetails;
  }

  async getPassSlipsBySupervisorId(supervisorId: string) {
    const passSlipsForApproval = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        where: { supervisorId, status: PassSlipApprovalStatus.FOR_SUPERVISOR_APPROVAL },
        order: { passSlipId: { dateOfApplication: 'ASC' } },
      },
    });

    const forApproval = await Promise.all(
      passSlipsForApproval.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });

        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );

    const passSlipsApproved = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        where: { supervisorId, status: PassSlipApprovalStatus.APPROVED },
      },
    });

    const approved = await Promise.all(
      passSlipsApproved.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });

        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );

    const passSlipsDisapproved = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        where: { supervisorId, status: PassSlipApprovalStatus.DISAPPROVED },
      },
    });

    const disapproved = await Promise.all(
      passSlipsDisapproved.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });
        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );

    const passSlipsCancelled = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        where: { supervisorId, status: PassSlipApprovalStatus.CANCELLED },
      },
    });
    const cancelled = await Promise.all(
      passSlipsCancelled.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });
        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );

    return { forApproval, completed: { approved, disapproved, cancelled } };
  }

  async getPassSlipsBySupervisorIdV2(supervisorId: string) {
    const passSlips = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: {
          supervisorId: true,
          status: true,
          hrmoApprovalDate: true,
          supervisorApprovalDate: true,
          hrmoDisapprovalRemarks: true,
          cancelRemarks: true,
          cancelledAt: true,
        },
        where: [
          {
            supervisorId,
            passSlipId: {
              dateOfApplication: Between(
                // manager approvals: the last 120 days
                dayjs().subtract(120, 'day').startOf('day').toDate(),
                dayjs(dayjs().add(1, 'day').format('YYYY-MM') + '-' + dayjs().daysInMonth()).toDate()
              ),
            },
          },
        ],
        order: { passSlipId: { dateOfApplication: 'DESC' } },
      },
      onError: () => new NotFoundException(),
    });

    const passSlipsWithDetails = await Promise.all(
      passSlips.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });

        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );
    return passSlipsWithDetails;
  }

  async getApprovedPassSlipsByEmployeeId(employeeId: string) {
    const passSlipsApproved = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        where: { passSlipId: { employeeId }, status: PassSlipApprovalStatus.APPROVED },
      },
    });

    const approved = await Promise.all(
      passSlipsApproved.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });

        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );
    return approved;
  }

  async getCurrentPassSlipsByEmployeeId(employeeId: string) {
    // only today's slips can block a new application: a previous day's unused or incomplete slip
    // (no time in yet, waiting for the end-of-day / ledger cron) must not stop the employee from applying
    const today = dayjs(dayjs().format('YYYY-MM-DD'));
    const basePassSlip = {
      employeeId,
      dateOfApplication: Between(today.toDate(), today.endOf('day').toDate()),
    };

    const passSlipsApproved = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        where: [
          {
            passSlipId: { ...basePassSlip, natureOfBusiness: NatureOfBusiness.PERSONAL, timeIn: IsNull() },
            status: PassSlipApprovalStatus.APPROVED,
          },
          {
            passSlipId: { ...basePassSlip, natureOfBusiness: NatureOfBusiness.PERSONAL, timeIn: IsNull() },
            status: PassSlipApprovalStatus.AWAITING_MEDICAL_CERTIFICATE,
          },
          {
            passSlipId: { ...basePassSlip, natureOfBusiness: NatureOfBusiness.OFFICIAL_BUSINESS, timeIn: IsNull() },
            status: PassSlipApprovalStatus.APPROVED,
          },
          {
            passSlipId: { ...basePassSlip, natureOfBusiness: NatureOfBusiness.WELLNESS_PASS, timeIn: IsNull() },
            status: PassSlipApprovalStatus.APPROVED,
          },
          {
            passSlipId: { ...basePassSlip, natureOfBusiness: NatureOfBusiness.HALF_DAY, timeOut: IsNull() },
            status: PassSlipApprovalStatus.APPROVED,
          },
          {
            passSlipId: { ...basePassSlip, natureOfBusiness: NatureOfBusiness.UNDERTIME, timeOut: IsNull() },
            status: PassSlipApprovalStatus.APPROVED,
          },
        ],
      },
    });

    const approved = await Promise.all(
      passSlipsApproved.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });

        const { dateOfApplication, ...restOfPassSlipId } = passSlipId;

        return { dateOfApplication: dayjs(dateOfApplication).format('YYYY-MM-DD'), ...restOfPassSlipId, ...names, ...restOfPassSlip };
      })
    );

    return approved;
  }

  async getPassSlipsByEmployeeId(employeeId: string) {
    const passSlipsForApproval = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: {
          supervisorId: true,
          status: true,
          hrmoApprovalDate: true,
          hrmoDisapprovalRemarks: true,
          cancelRemarks: true,
          cancelledAt: true,
          supervisorApprovalDate: true,
        },
        where: [
          { passSlipId: { employeeId }, status: PassSlipApprovalStatus.FOR_SUPERVISOR_APPROVAL },
          { passSlipId: { employeeId }, status: PassSlipApprovalStatus.FOR_HRMO_APPROVAL },
        ],
        order: { createdAt: 'DESC' },
      },
    });

    const forApproval = await Promise.all(
      passSlipsForApproval.map(async (passSlip) => {
        const { passSlipId, ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId: passSlip.passSlipId.employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });

        return { ...passSlipId, ...names, ...restOfPassSlip };
      })
    );

    const passSlipsApprovedDisapprovedForDispute = (await this.rawQuery(
      `
      SELECT 
        psa.created_at createdAt,
        psa.updated_at updatedAt,
        psa.deleted_at deletedAt,
        ps.pass_slip_id id,
        ps.employee_id_fk employeeId,
        psa.supervisor_id_fk supervisorId, 
        ps.is_medical isMedical,
        psa.status status,
        DATE_FORMAT(ps.date_of_application,'%Y-%m-%d %H:%i:%s') dateOfApplication,
        nature_of_business natureOfBusiness, 
        ob_transportation obTransportation, 
        DATE_FORMAT(psa.supervisor_approval_date,'%Y-%m-%d %H:%i:%s') supervisorApprovalDate,
        estimate_hours estimateHours,
        purpose_destination purposeDestination,
        time_in timeIn,
        time_out timeOut,
        ps.is_dispute_approved isDisputeApproved,
        ps.dispute_remarks disputeRemarks,
        ps.encoded_time_in encodedTimeIn,
        ps.encoded_time_out encodedTimeOut,
        ps.is_deductible_to_pay isDeductibleToPay, 
        is_cancelled isCancelled,
        DATE_FORMAT(psa.hrmo_approval_date,'%Y-%m-%d %H:%i:%s') hrmoApprovalDate,
        hrmo_disapproval_remarks hrmoDisapprovalRemarks,
        psa.cancel_remarks cancelRemarks,
        DATE_FORMAT(psa.cancelled_at,'%Y-%m-%d %H:%i:%s') cancelledAt
      FROM pass_slip_approval psa 
        INNER JOIN pass_slip ps ON ps.pass_slip_id = psa.pass_slip_id_fk 
      WHERE ps.employee_id_fk = ? AND 
      (
        status = 'approved' 
        OR status = 'disapproved' 
        OR status = 'for dispute' 
        OR status = 'cancelled' 
        OR status = 'awaiting medical certificate' 
        OR status = 'approved with medical certificate' 
        OR status = 'approved without medical certificate'
        OR status = 'disapproved by hrmo' 
        OR status = 'disapproved' 
        OR status = 'unused'
      ) 
      ORDER BY ps.date_of_application DESC,psa.status ASC;  
    `,
      [employeeId]
    )) as {
      createdAt: Date;
      updatedAt: Date;
      deletedAt: Date;
      id: string;
      employeeId: string;
      supervisorId: string;
      status: PassSlipApprovalStatus;
      natureOfBusiness: NatureOfBusiness;
      obTransportation: ObTransportation;
      estimateHours: number;
      purposeDestination: string;
      timeIn: number;
      timeOut: number;
      isDisputeApproved: boolean;
      disputeRemarks: string;
      isMedical: boolean;
      encodedTimeIn: number;
      encodedTimeOut: number;
      isCancelled: boolean;
      supervisorApprovalDate: Date;
      hrmoApprovalDate: Date;
      isDeductibleToPay: boolean;
      hrmoDisapprovalRemarks: string;
      cancelRemarks: string;
      cancelledAt: string;
    }[];

    const approvedDisapproved = await Promise.all(
      passSlipsApprovedDisapprovedForDispute.map(async (passSlip) => {
        const { ...restOfPassSlip } = passSlip;

        const names = await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
          action: 'send',
          payload: { employeeId, supervisorId: passSlip.supervisorId },
          pattern: 'get_employee_supervisor_names',
          onError: (error) => new NotFoundException(error),
        });
        return { ...names, ...restOfPassSlip, isDeductibleToPay: !!restOfPassSlip.isDeductibleToPay };
      })
    );

    const allowedToApplyForNew = (await this.getCurrentPassSlipsByEmployeeId(employeeId)).length > 0 ? false : true;
    const passSlips = { forApproval, completed: approvedDisapproved, allowedToApplyForNew };
    return passSlips;
  }

  private async getSupervisorAndEmployeeNames(employeeId: string, supervisorId: string) {
    const names = (await this.client.call<string, { employeeId: string; supervisorId: string }, object>({
      action: 'send',
      payload: { employeeId, supervisorId },
      pattern: 'get_employee_supervisor_names',
      onError: (error) => new NotFoundException(error),
    })) as {
      employeeName: string;
      employeeSignature: string;
      supervisorName: string;
      supervisorSignature: string;
    };
    return names;
  }

  async getAllPassSlips() {
    const passSlips = <PassSlipApproval[]>await this.passSlipApprovalService
      .queryBuilder('t')
      .addSelect('supervisor_id_fk', 'supervisorId')
      .addSelect('pass_slip_id_fk', 'passSlipId')
      .addSelect('status', 'status')
      .addSelect(`DATE_FORMAT(t.created_at,'%m')`, 'dateApplied')
      .orderBy('t.created_at', 'DESC')
      .addOrderBy('status', 'ASC')
      .leftJoinAndSelect('t.passSlipId', 'passSlipId')
      .where(`DATE_FORMAT(t.created_at,'%Y-%m-%d') = :dateApplied`, { dateApplied: dayjs().format('YYYY-MM-DD').toString() })
      .getMany();

    const passSlipDetails = await Promise.all(
      passSlips.map(async (passSlip) => {
        const names = await this.getSupervisorAndEmployeeNames(passSlip.passSlipId.employeeId, passSlip.supervisorId);
        const employeeDetails = await this.employeeService.getBasicEmployeeDetails(passSlip.passSlipId.employeeId);

        const { passSlipId, ...restOfPassSlip } = passSlip;
        const { dateOfApplication, ...restOfPassSlipId } = passSlipId;
        return {
          ...restOfPassSlip,
          dateOfApplication: dayjs(dateOfApplication).format('YYYY-MM-DD'),
          ...restOfPassSlipId,
          ...names,
          avatarUrl: employeeDetails.photoUrl,
          assignmentName: employeeDetails.assignment.name,
        };
      })
    );
    return passSlipDetails;
  }

  async getPassSlipsByYearMonth(yearMonth: string) {
    dayjs(yearMonth + '-01').format('YYYY-MM');
    const passSlips = <PassSlipApproval[]>await this.passSlipApprovalService
      .queryBuilder('t')
      .addSelect('supervisor_id_fk', 'supervisorId')
      .addSelect('pass_slip_id_fk', 'passSlipId')
      .addSelect('status', 'status')
      .addSelect(`DATE_FORMAT(t.created_at,'%m')`, 'dateApplied')
      .orderBy('t.created_at', 'DESC')
      .addOrderBy('status', 'ASC')
      .leftJoinAndSelect('t.passSlipId', 'passSlipId')
      .where(`DATE_FORMAT(t.created_at,'%Y-%m') = :yearMonth`, { yearMonth: dayjs(yearMonth + '-01').format('YYYY-MM') })
      .getMany();

    const passSlipDetails = await Promise.all(
      passSlips.map(async (passSlip) => {
        let employeeId;
        try {
          employeeId = passSlip.passSlipId.employeeId;
          const names = await this.getSupervisorAndEmployeeNames(passSlip.passSlipId.employeeId, passSlip.supervisorId);
          const employeeDetails = await this.employeeService.getBasicEmployeeDetails(passSlip.passSlipId.employeeId);

          const { passSlipId, ...restOfPassSlip } = passSlip;
          const { dateOfApplication, ...restOfPassSlipId } = passSlipId;
          // cancelled by the employee or the manager: who (name) for the EMS pass slip view
          const cancelledByName = restOfPassSlip.cancelledBy
            ? (
                (await this.rawQuery(`SELECT ${process.env.HRMS_DB_NAME}get_employee_fullname(?) name;`, [restOfPassSlip.cancelledBy])) as {
                  name: string;
                }[]
              )[0]?.name ?? null
            : null;
          return {
            ...restOfPassSlip,
            dateOfApplication: dayjs(dateOfApplication).format('YYYY-MM-DD'),
            ...restOfPassSlipId,
            ...names,
            cancelledByName,
            avatarUrl: employeeDetails.photoUrl,
            assignmentName: employeeDetails.assignment.name,
          };
        } catch (error) {
          console.log(employeeId);
          return null;
        }
      })
    );

    return passSlipDetails;
  }

  async getAllOngoingPassSlips() {
    const passSlips = <PassSlipApproval[]>await this.passSlipApprovalService.crud().findAll({
      find: {
        relations: { passSlipId: true },
        select: { supervisorId: true, status: true, cancelRemarks: true, cancelledAt: true },
        order: { createdAt: 'DESC', status: 'ASC' },
        where: [{ passSlipId: { timeIn: Not(IsNull()), timeOut: IsNull() } }, { passSlipId: { timeIn: IsNull(), timeOut: IsNull() } }],
      },
    });

    const passSlipDetails = await Promise.all(
      passSlips.map(async (passSlip) => {
        const names = await this.getSupervisorAndEmployeeNames(passSlip.passSlipId.employeeId, passSlip.supervisorId);

        const assignment = await this.getEmployeeAssignment(passSlip.passSlipId.employeeId);

        const { passSlipId, ...restOfPassSlip } = passSlip;
        return { ...restOfPassSlip, ...passSlipId, ...names, assignmentName: assignment.assignment.name };
      })
    );
    return passSlipDetails;
  }

  private async getEmployeeAssignment(employeeId: string) {
    const assignment = (await this.client.call<string, string, object>({
      action: 'send',
      payload: employeeId,
      pattern: 'find_employee_ems',
      onError: (error) => new NotFoundException(error),
    })) as {
      userId: string;
      companyId: string;
      assignment: { id: string; name: string; positionId: string; positionTitle: string; salary: string };
      userRole: string;
    };
    return assignment;
  }

  async getPassSlipDetails(passSlipId: string) {
    const passSlip = (
      await this.rawQuery(
        `
    SELECT 
    ps.pass_slip_id id, 
      date_of_application dateOfApplication, 
      nature_of_business natureOfBusiness, 
      ob_transportation obTransportation, 
    estimate_hours estimateHours,
      purpose_destination purposeDestination,
      time_out timeOut,
      time_in timeIn,
      employee_id_fk employeeId,
      supervisor_id_fk supervisorId
  FROM pass_slip ps 
  INNER JOIN pass_slip_approval psa ON ps.pass_slip_id = psa.pass_slip_id_fk 
  WHERE ps.pass_slip_id = ?;`,
        [passSlipId]
      )
    )[0];

    const { employeeId, supervisorId, ...rest } = passSlip;
    const employeeAssignment = await this.getEmployeeAssignment(employeeId);
    const employeeSupervisorNames = await this.getSupervisorAndEmployeeNames(employeeId, supervisorId);
    const { employeeName, employeeSignature, supervisorName, supervisorSignature } = employeeSupervisorNames;
    return {
      ...rest,
      employee: { name: employeeName, signature: employeeSignature },
      supervisor: { name: supervisorName, signature: supervisorSignature },
      assignment: abbreviate(employeeAssignment.assignment.name),
    };
  }

  async deletePassSlip(id: string) {
    const passSlip = await this.getPassSlip(id);
    const deletePassSlipApprovalResults = await this.passSlipApprovalService.crud().delete({ deleteBy: { passSlipId: { id } }, softDelete: false });
    const deletePassSlipResult = await this.crud().delete({ deleteBy: { id }, softDelete: false });
    if (deletePassSlipApprovalResults.affected > 0 && deletePassSlipResult.affected > 0) return passSlip;
  }

  async getPassSlip(id: string) {
    return await this.crudService.findOne({
      find: { where: { id } },
      onError: ({ error }) => {
        return new HttpException(error, HttpStatus.BAD_REQUEST, { cause: error as Error });
      },
    });
  }

  async updatePassSlipTimeRecord(updatePassSlipTimeRecordDto: UpdatePassSlipTimeRecordDto) {
    const { id, action } = updatePassSlipTimeRecordDto;
    const timeNow = dayjs().format('HH:mm:ss');
    let timeIn = null,
      timeOut = null;
    action === 'time in' ? (timeIn = timeNow) : (timeOut = timeNow);
    let updateResult = null;

    if (action === 'time in') {
      updateResult = await this.crud().update({
        dto: { id, timeIn },
        updateBy: { id },
        onError: () => new InternalServerErrorException(),
      });
    } else {
      const passSlipDetails = await this.getPassSlip(id);
      const { employeeId, natureOfBusiness, dateOfApplication } = passSlipDetails;
      updateResult = await this.crud().update({
        dto: { id, timeOut },
        updateBy: { id },
        onError: () => new InternalServerErrorException(),
      });

      if (natureOfBusiness === NatureOfBusiness.UNDERTIME || natureOfBusiness === NatureOfBusiness.HALF_DAY) {
        const companyId = await this.employeeService.getCompanyId(employeeId);
        //patch to dtr ;set has correction to 1
        await this.rawQuery(`UPDATE daily_time_record SET time_out = ?,has_correction = 1 WHERE company_id_fk=? AND dtr_date=?;`, [
          timeOut,
          companyId,
          dayjs(dateOfApplication).format('YYYY-MM-DD'),
        ]);
      }
    }
    if (updateResult.affected > 0) return updatePassSlipTimeRecordDto;
  }

  async cancelPassSlip(passSlipHrCancellationDto: PassSlipHrCancellationDto) {
    const { passSlipId } = passSlipHrCancellationDto;
    const result = await this.passSlipApprovalService
      .crud()
      .update({ dto: { status: PassSlipApprovalStatus.CANCELLED }, updateBy: { passSlipId }, onError: () => new InternalServerErrorException() });
    if (result.affected > 0) return { ...passSlipHrCancellationDto, status: PassSlipApprovalStatus.CANCELLED };
  }

  /**
   * HR edits the pass slip time logs. Allowed whatever the status, including UNUSED (the employee did go out but
   * the logs were missing): an UNUSED slip becomes APPROVED. For Personal Business, Half Day and Undertime the
   * leave ledger is updated right away: the deduction is posted, or the existing one recomputed from the new logs.
   */
  /**
   * Before HR saves a pass slip time log: can a leave deduction be posted for it?
   * needsSchedule = a Personal Business / Half Day / Undertime slip of a permanent or casual employee with no schedule
   * on the slip date (the time log is still saved, but no deduction is posted until a schedule is set and the
   * time log is submitted again, or the nightly ledger job runs).
   */
  async checkPassSlipSchedule(id: string) {
    const passSlip = (
      (await this.rawQuery(
        `SELECT employee_id_fk employeeId, nature_of_business natureOfBusiness, DATE_FORMAT(date_of_application, '%Y-%m-%d') date
           FROM pass_slip WHERE pass_slip_id = ?;`,
        [id]
      )) as { employeeId: string; natureOfBusiness: NatureOfBusiness; date: string }[]
    )[0];
    if (!passSlip) throw new NotFoundException('Pass slip not found.');

    const deductible = [NatureOfBusiness.PERSONAL, NatureOfBusiness.HALF_DAY, NatureOfBusiness.UNDERTIME].includes(passSlip.natureOfBusiness);
    const natureOfAppointment = deductible ? await this.getNatureOfAppointmentOnDate(passSlip.employeeId, passSlip.date) : null;
    const charged = deductible && (natureOfAppointment === 'permanent' || natureOfAppointment === 'casual');

    let hasSchedule = true;
    if (charged) {
      const companyId = await this.getCompanyIdFromHris(passSlip.employeeId);
      try {
        hasSchedule = !!(await this.getScheduleForDate(passSlip.employeeId, companyId, passSlip.date)).schedule;
      } catch {
        hasSchedule = false;
      }
    }
    return { date: passSlip.date, hasSchedule, needsSchedule: charged && !hasSchedule };
  }

  async hrUpdatePassSlipTimeLog(hrUpdatePassSlipTimeRecordDto: HrUpdatePassSlipTimeRecordDto) {
    const { id, timeIn, timeOut } = hrUpdatePassSlipTimeRecordDto;
    const result = await this.crud().update({
      dto: { timeIn, timeOut },
      updateBy: { id },
    });

    const passSlip = (
      (await this.rawQuery(
        `SELECT ${this.passSlipSelect} FROM pass_slip ps INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id WHERE ps.pass_slip_id = ?;`,
        [id]
      )) as PassSlipForLedger[]
    )[0];
    if (!passSlip) return result;

    if ((passSlip.status as unknown as string) === 'unused' && passSlip.timeOut !== null) {
      await this.rawQuery(`UPDATE pass_slip_approval SET status = 'approved' WHERE pass_slip_id_fk = ?;`, [id]);
    }

    const deductible = [NatureOfBusiness.PERSONAL, NatureOfBusiness.HALF_DAY, NatureOfBusiness.UNDERTIME];
    if (!deductible.includes(passSlip.natureOfBusiness) || passSlip.timeOut === null) return result;

    const existing = (await this.rawQuery(
      `SELECT leave_card_ledger_id id, debit_value debitValue FROM leave_card_ledger_debit WHERE pass_slip_id_fk = ? AND deleted_at IS NULL;`,
      [id]
    )) as { id: string; debitValue: string }[];

    if (existing.length === 0) {
      // not posted yet (unused, or still inside the dispute window): post it now
      await this.finalizePassSlip(passSlip);
      return result;
    }

    // already posted: recompute from the new logs
    const date = dayjs(passSlip.dateOfApplication).format('YYYY-MM-DD');
    const companyId = (await this.employeeService.getEmployeeDetails(passSlip.employeeId)).companyId;
    const { schedule } = await this.getScheduleForDate(passSlip.employeeId, companyId, date);
    if (!schedule) return result;
    const debitValue = minutesToCredits(
      computeDeductibleMinutes({
        natureOfBusiness: passSlip.natureOfBusiness,
        timeOut: passSlip.timeOut as unknown as string,
        timeIn: (passSlip.timeIn ?? schedule.timeOut) as unknown as string,
        schedule,
      })
    );
    if (debitValue <= 0) {
      await this.rawQuery(`UPDATE leave_card_ledger_debit SET deleted_at = NOW(6) WHERE leave_card_ledger_id = ?;`, [existing[0].id]);
    } else if (Number(existing[0].debitValue) !== debitValue) {
      await this.rawQuery(`UPDATE leave_card_ledger_debit SET debit_value = ? WHERE leave_card_ledger_id = ?;`, [debitValue, existing[0].id]);
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // PASS SLIP END-OF-DAY / LEDGER PROCESSING
  //
  // 23:45  updatePassSlipStatusCron  -> today's slips with no time logs become UNUSED / CANCELLED
  // 23:50  updateMedicalPassSlips    -> 'awaiting medical certificate' after 3 weekdays -> 'approved without medical certificate'
  // 23:55  addPassSlipsToLedger      -> after the 3-weekday dispute window: auto-fill missing pass slip IN
  //                                     with schedule time out, then post the leave ledger debit
  // ---------------------------------------------------------------------------

  /** Working days an employee has to dispute a pass slip before it is finalized. */
  private static readonly DISPUTE_WINDOW_WORKING_DAYS = 3;
  /** How far back the ledger cron looks for slips it may have missed (e.g. server down, dispute resolved late). */
  private static readonly LEDGER_CATCH_UP_DAYS = 30;

  private readonly passSlipSelect = `
        ps.pass_slip_id id,
        ps.employee_id_fk employeeId,
        ps.date_of_application dateOfApplication,
        ps.nature_of_business natureOfBusiness,
        ps.time_in timeIn,
        ps.time_out timeOut,
        ps.is_medical isMedical,
        ps.encoded_time_in encodedTimeIn,
        ps.encoded_time_out encodedTimeOut,
        ps.ob_transportation obTransportation,
        ps.estimate_hours estimateHours,
        ps.purpose_destination purposeDestination,
        ps.is_cancelled isCancelled,
        ps.dispute_remarks disputeRemarks,
        ps.is_dispute_approved isDisputeApproved,
        ps.is_deductible_to_pay isDeductibleToPay,
        psa.status status,
        ps.created_at createdAt,
        ps.updated_at updatedAt,
        ps.deleted_at deletedAt`;

  @Cron('0 45 23 * * 0-6')
  @ExclusiveJob('pass-slip:updatePassSlipStatusCron')
  async updatePassSlipStatusCron() {
    await this.updatePassSlipStatusByDate(dayjs().format('YYYY-MM-DD'));
    // catch up slips of the previous days that are still without a time in (missed or failed runs)
    for (let back = 1; back <= PassSlipService.AUTO_TIME_IN_CATCH_UP_DAYS; back++) {
      await this.autoFillMissingTimeInByDate(dayjs().subtract(back, 'day').format('YYYY-MM-DD'));
    }
  }

  /** Days before today re-checked for a missing pass slip time in at the end-of-day run. */
  static readonly AUTO_TIME_IN_CATCH_UP_DAYS = 7;

  /**
   * Every 15 minutes: today's slips that are out (no time in) get the schedule time out as time in once
   * the employee's schedule time out has passed, so the employee is "auto out" at the end of the day
   * instead of waiting for the 23:45 run.
   */
  @Cron('0 */15 * * * *')
  @ExclusiveJob('pass-slip:autoTimeInAfterScheduleCron')
  async autoTimeInAfterScheduleCron() {
    await this.autoFillMissingTimeInByDate(dayjs().format('YYYY-MM-DD'), dayjs().format('HH:mm:ss'));
  }

  /** Rule 2.2: both time logs empty at end of day -> UNUSED (approved) or CANCELLED (never approved). */
  async updatePassSlipStatusByDate(dateString: string) {
    const passSlips = (await this.rawQuery(
      `SELECT ${this.passSlipSelect}
         FROM pass_slip ps
        INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
        WHERE DATE_FORMAT(ps.date_of_application,'%Y-%m-%d') = DATE_FORMAT(?,'%Y-%m-%d')
          AND ps.time_out IS NULL AND ps.time_in IS NULL
          AND psa.status IN ('approved','awaiting medical certificate','for supervisor approval','for hrmo approval');`,
      [dateString]
    )) as PassSlipForLedger[];

    for (const { id, status } of passSlips) {
      try {
        const newStatus =
          status === PassSlipApprovalStatus.APPROVED || status === PassSlipApprovalStatus.AWAITING_MEDICAL_CERTIFICATE
            ? PassSlipApprovalStatus.UNUSED
            : PassSlipApprovalStatus.CANCELLED;
        await this.passSlipApprovalService.crud().update({ dto: { status: newStatus }, updateBy: { passSlipId: { id } } });
      } catch (error) {
        console.error(`[pass-slip] status update failed for ${id}:`, error);
      }
    }
    const autoTimedIn = await this.autoFillMissingTimeInByDate(dateString);
    console.log(`-------------- PASS SLIP STATUS CRON DONE (${passSlips.length} unused/cancelled, ${autoTimedIn} auto time in) --------------------`);
    return { processed: passSlips.length, autoTimedIn };
  }

  /**
   * End of day: pass slips with a time out but no time in (employee never scanned back in, or an
   * Undertime / Half Day slip) get the schedule time out as time in, the same day. Disputes can still
   * replace it with the encoded time in. Returns the number of slips updated.
   */
  async autoFillMissingTimeInByDate(dateString: string, onlyIfScheduleEndedBy?: string) {
    const passSlips = (await this.rawQuery(
      `SELECT ${this.passSlipSelect}
         FROM pass_slip ps
        INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
        WHERE DATE_FORMAT(ps.date_of_application,'%Y-%m-%d') = DATE_FORMAT(?,'%Y-%m-%d')
          AND ps.time_out IS NOT NULL AND ps.time_in IS NULL
          AND psa.status IN ('approved','awaiting medical certificate','approved with medical certificate','approved without medical certificate');`,
      [dateString]
    )) as PassSlipForLedger[];

    let updated = 0;
    for (const passSlip of passSlips) {
      try {
        const date = dayjs(passSlip.dateOfApplication).format('YYYY-MM-DD');
        const companyId = await this.getCompanyIdFromHris(passSlip.employeeId);
        if (!companyId) {
          console.warn(`[pass-slip] auto time in: no company id for ${passSlip.employeeId}; ${passSlip.id} left for the ledger cron`);
          continue;
        }
        const { schedule } = await this.getScheduleForDate(passSlip.employeeId, companyId, date);
        if (!schedule?.timeOut) {
          console.warn(`[pass-slip] auto time in: no schedule for ${passSlip.employeeId} on ${date}; ${passSlip.id} left for the ledger cron`);
          continue;
        }
        // during the day: wait until the schedule time out has passed
        if (onlyIfScheduleEndedBy && toMinutes(onlyIfScheduleEndedBy) < toMinutes(schedule.timeOut)) continue;
        // pass slip out after the schedule time out (overtime): nothing to fill
        if (toMinutes(passSlip.timeOut as unknown as string) >= toMinutes(schedule.timeOut)) continue;
        await this.rawQuery(`UPDATE pass_slip SET time_in = ? WHERE pass_slip_id = ? AND time_in IS NULL;`, [schedule.timeOut, passSlip.id]);
        updated++;
      } catch (error) {
        console.error(`[pass-slip] auto time in failed for ${passSlip.id}:`, error);
      }
    }
    return updated;
  }

  /** Rule 2.4.3: still awaiting medical certificate after 3 weekdays -> approved without medical certificate (VL). */
  @Cron('0 50 23 * * 0-6')
  @ExclusiveJob('pass-slip:updateMedicalPassSlips')
  async updateMedicalPassSlips() {
    const passSlips = (await this.rawQuery(
      `SELECT ps.pass_slip_id id
         FROM pass_slip ps
        INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
        WHERE get_nth_working_day_after(ps.date_of_application, ?) <= DATE_FORMAT(now(),'%Y-%m-%d')
          AND psa.status = 'awaiting medical certificate';`,
      [PassSlipService.DISPUTE_WINDOW_WORKING_DAYS]
    )) as { id: string }[];

    for (const { id } of passSlips) {
      try {
        await this.passSlipApprovalService
          .crud()
          .update({ dto: { status: PassSlipApprovalStatus.APPROVED_WITHOUT_MEDICAL_CERTIFICATE }, updateBy: { passSlipId: { id } } });
      } catch (error) {
        console.error(`[pass-slip] medical status update failed for ${id}:`, error);
      }
    }
  }

  @Cron('0 55 23 * * 0-6')
  @ExclusiveJob('pass-slip:addPassSlipsToLedger')
  async addPassSlipsToLedger() {
    return await this.postPassSlipsToLedger({ asOf: dayjs().format('YYYY-MM-DD') });
  }

  /** Manual: process slips whose 3-weekday dispute window ends on the given date. */
  async addPassSlipsToLedgerManually2DaysFromSpecifiedDate(dateFiled: Date) {
    return await this.postPassSlipsToLedger({ asOf: dayjs(dateFiled).format('YYYY-MM-DD') });
  }

  /** Manual: process slips filed on a specific date (ignores the dispute window). */
  async addPassSlipsToLedgerManually(date: string) {
    return await this.postPassSlipsToLedger({ dateOfApplication: dayjs(date).format('YYYY-MM-DD') });
  }

  private async postPassSlipsToLedger(filter: { asOf?: string; dateOfApplication?: string }) {
    const where = filter.dateOfApplication
      ? `DATE_FORMAT(ps.date_of_application,'%Y-%m-%d') = ?`
      : `get_nth_working_day_after(ps.date_of_application, ${PassSlipService.DISPUTE_WINDOW_WORKING_DAYS}) <= ?
         AND ps.date_of_application >= DATE_SUB(?, INTERVAL ${PassSlipService.LEDGER_CATCH_UP_DAYS} DAY)`;
    const params = filter.dateOfApplication ? [filter.dateOfApplication] : [filter.asOf, filter.asOf];

    // ordered so Wellness Pass quarter usage accumulates in filing order
    const passSlips = (await this.rawQuery(
      `SELECT ${this.passSlipSelect}
         FROM pass_slip ps
        INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
        WHERE ${where}
          AND ps.time_out IS NOT NULL
          AND psa.status IN ('approved','approved with medical certificate','approved without medical certificate')
          AND NOT EXISTS (SELECT 1 FROM leave_card_ledger_debit l WHERE l.pass_slip_id_fk = ps.pass_slip_id)
        ORDER BY ps.date_of_application ASC, ps.created_at ASC;`,
      params
    )) as PassSlipForLedger[];

    let posted = 0;
    const failed: string[] = [];
    // sequential on purpose: Wellness Pass allowance depends on earlier slips in the quarter
    for (const passSlip of passSlips) {
      try {
        if (await this.finalizePassSlip(passSlip)) posted++;
      } catch (error) {
        failed.push(passSlip.id);
        console.error(`[pass-slip] ledger posting failed for ${passSlip.id}:`, error);
      }
    }
    console.log(`-------------- PASS SLIP LEDGER CRON DONE: ${posted} posted, ${failed.length} failed of ${passSlips.length} --------------------`);
    return { processed: passSlips.length, posted, failed };
  }

  /** Schedule in effect for the employee on a date: DTR schedule first, else assigned schedule. */
  /** Company id straight from the HRIS employees table (no microservice call; used by the 15-minute job). */
  private async getCompanyIdFromHris(employeeId: string): Promise<string | null> {
    const rows = (await this.rawQuery(`SELECT company_id companyId FROM ${process.env.HRMS_DB_NAME}employees WHERE _id = ? LIMIT 1;`, [
      employeeId,
    ])) as { companyId: string | null }[];
    return rows[0]?.companyId ?? null;
  }

  private async getScheduleForDate(employeeId: string, companyId: string, date: string) {
    const dtr = (await this.rawQuery(
      `SELECT dtr.daily_time_record_id dtrId, dtr.time_out dtrTimeOut, s.schedule_id scheduleId,
              s.time_in timeIn, s.time_out timeOut, s.lunch_out lunchOut, s.lunch_in lunchIn
         FROM daily_time_record dtr
        INNER JOIN schedule s ON dtr.schedule_id_fk = s.schedule_id
        WHERE DATE_FORMAT(dtr.dtr_date,'%Y-%m-%d') = ? AND dtr.company_id_fk = ?
        LIMIT 1;`,
      [date, companyId]
    )) as { dtrId: string; dtrTimeOut: string | null; scheduleId: string; timeIn: string; timeOut: string; lunchOut: string; lunchIn: string }[];
    if (dtr.length > 0) return { dtr: dtr[0], schedule: dtr[0] as ScheduleWindow & { scheduleId: string } };

    const { schedule } = (await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, dayjs(date).toDate())) as {
      schedule: { id?: string; timeIn?: string; timeOut?: string; lunchOut?: string; lunchIn?: string };
    };
    if (!schedule || !schedule.timeIn || !schedule.timeOut) return { dtr: null, schedule: null };
    return {
      dtr: null,
      schedule: {
        scheduleId: schedule.id,
        timeIn: schedule.timeIn,
        timeOut: schedule.timeOut,
        lunchOut: schedule.lunchOut,
        lunchIn: schedule.lunchIn,
      },
    };
  }

  /** Wellness Pass minutes already used by this employee earlier in the same quarter (lunch excluded). */
  private async getWellnessMinutesUsedBefore(passSlip: PassSlipForLedger, companyId: string) {
    const earlier = (await this.rawQuery(
      `SELECT ps.pass_slip_id id, ps.date_of_application dateOfApplication, ps.time_out timeOut, ps.time_in timeIn
         FROM pass_slip ps
        INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
        WHERE ps.employee_id_fk = ?
          AND ps.nature_of_business = ?
          AND ps.time_out IS NOT NULL
          AND psa.status IN ('approved','approved with medical certificate','approved without medical certificate')
          AND ps.date_of_application >= ?
          AND (ps.date_of_application < ? OR (ps.date_of_application = ? AND ps.created_at < ?))
          AND ps.pass_slip_id <> ?;`,
      [
        passSlip.employeeId,
        NatureOfBusiness.WELLNESS_PASS,
        quarterStart(passSlip.dateOfApplication),
        passSlip.dateOfApplication,
        passSlip.dateOfApplication,
        passSlip.createdAt,
        passSlip.id,
      ]
    )) as { id: string; dateOfApplication: Date; timeOut: string; timeIn: string | null }[];

    let used = 0;
    for (const slip of earlier) {
      const { schedule } = await this.getScheduleForDate(passSlip.employeeId, companyId, dayjs(slip.dateOfApplication).format('YYYY-MM-DD'));
      if (!schedule) continue;
      used += computeUsedMinutes({ natureOfBusiness: NatureOfBusiness.WELLNESS_PASS, timeOut: slip.timeOut, timeIn: slip.timeIn, schedule });
    }
    return used;
  }

  /**
   * Finalize one pass slip after its dispute window:
   *  - auto-fill missing pass slip IN with the schedule time out (rule 2.3.1)
   *  - fill a missing DTR time out (never overwrites a biometric punch)
   *  - compute deductible minutes and post the ledger debit (3 decimals, rounded up)
   * Returns true if a debit was posted.
   */
  private async finalizePassSlip(passSlip: PassSlipForLedger): Promise<boolean> {
    const { id, employeeId, natureOfBusiness, timeOut } = passSlip;
    const date = dayjs(passSlip.dateOfApplication).format('YYYY-MM-DD');
    const companyId = (await this.employeeService.getEmployeeDetails(employeeId)).companyId;

    const { dtr, schedule } = await this.getScheduleForDate(employeeId, companyId, date);
    if (!schedule) {
      console.warn(`[pass-slip] no schedule for employee ${employeeId} on ${date}; skipped ${id}`);
      return false;
    }

    // 1. no pass slip IN within the dispute window -> use schedule time out
    const originalTimeIn = passSlip.timeIn;
    const timeIn = originalTimeIn ?? schedule.timeOut;
    if (originalTimeIn === null) {
      await this.crud().update({ dto: { timeIn: timeIn as unknown as number }, updateBy: { id } });
    }
    // never came back: no IN, or the IN is the schedule time out filled by the end-of-day cron
    const neverReturned = originalTimeIn === null || neverCameBack(originalTimeIn as unknown as string, schedule);

    // 2. employee never came back -> make sure the DTR has a time out
    if (neverReturned) {
      // Official Business = still working -> schedule time out; others left at pass slip time out
      const dtrTimeOut = natureOfBusiness === NatureOfBusiness.OFFICIAL_BUSINESS ? schedule.timeOut : timeOut;
      if (!dtr) {
        await this.dailyTimeRecordService.createDtrOnce({
          dto: { companyId, dtrDate: date, scheduleId: schedule.scheduleId, timeOut: dtrTimeOut as unknown as number, hasCorrection: true } as never,
        });
      } else if (dtr.dtrTimeOut === null) {
        await this.rawQuery(`UPDATE daily_time_record SET time_out = ?, has_correction = 1 WHERE daily_time_record_id = ?;`, [dtrTimeOut, dtr.dtrId]);
      }
    }

    // 3. this pass slip accounts for leaving early. The face scanner (DTR undertime / half day) may have
    //    deducted the same early exit first; only the first deduction stays, so skip this one.
    const coversDtrTimeOut =
      natureOfBusiness === NatureOfBusiness.UNDERTIME ||
      natureOfBusiness === NatureOfBusiness.HALF_DAY ||
      ((natureOfBusiness === NatureOfBusiness.PERSONAL || natureOfBusiness === NatureOfBusiness.WELLNESS_PASS) && neverReturned);
    if (coversDtrTimeOut) {
      const { debitCount } = (await this.rawQuery(DTR_EARLY_OUT_DEBIT_ON_DATE_SQL, [companyId, date]))[0];
      if (Number(debitCount) > 0) {
        console.log(`[pass-slip] ${id}: early exit already deducted from the DTR on ${date}; pass slip debit skipped`);
        return false;
      }
    }

    // 4. no leave credit deduction for Official Business or job order / contract of service
    if (natureOfBusiness === NatureOfBusiness.OFFICIAL_BUSINESS) return false;
    // only permanent / casual personnel are charged, based on the appointment in effect on the slip date
    // (NOSI/NOSA), not today's appointment: e.g. a job order who became permanent on 2026-09-01 is not
    // charged for slips before that date
    const natureOfAppointment = await this.getNatureOfAppointmentOnDate(employeeId, date);
    if (natureOfAppointment !== 'permanent' && natureOfAppointment !== 'casual') return false;

    const wellnessMinutesUsedThisQuarter =
      natureOfBusiness === NatureOfBusiness.WELLNESS_PASS ? await this.getWellnessMinutesUsedBefore(passSlip, companyId) : 0;

    const deductibleMinutes = computeDeductibleMinutes({
      natureOfBusiness,
      timeOut: timeOut as unknown as string,
      timeIn: timeIn as unknown as string,
      schedule,
      wellnessMinutesUsedThisQuarter,
    });
    const debitValue = minutesToCredits(deductibleMinutes);
    if (debitValue <= 0) return false;

    // Wellness Pass excess -> SL; falls back to VL when the SL balance is zero or negative.
    // Other natures stay NULL so sp_generate_leave_ledger_view applies its usual VL/SL rules.
    let leaveTypeCharged: 'VL' | 'SL' | null = null;
    if (natureOfBusiness === NatureOfBusiness.WELLNESS_PASS) {
      const slBalance = await this.getSickLeaveBalance(employeeId, companyId, date);
      leaveTypeCharged = slBalance > 0 ? 'SL' : 'VL';
    }

    try {
      await this.leaveCardLedgerDebitService.addLeaveCardLedgerDebit({
        passSlipId: { ...passSlip, timeIn: timeIn as unknown as number } as never,
        debitValue,
        leaveTypeCharged,
      });
    } catch (error) {
      // another cron run posted this slip at the same moment; the unique key keeps a single debit
      // (the crud helper wraps the MySQL error, so check the ledger instead of the error code)
      const existing = (await this.rawQuery(`SELECT COUNT(*) n FROM leave_card_ledger_debit WHERE pass_slip_id_fk = ?;`, [id]))[0];
      if (Number(existing?.n) > 0) {
        console.warn(`[pass-slip] ${id} already posted by another run; duplicate debit not created`);
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * Nature of appointment in effect on a date, from NOSI/NOSA: the latest record effective on or before the
   * date, through its plantilla position. 'inactive' (separated) and no record yet return null.
   */
  private async getNatureOfAppointmentOnDate(employeeId: string, date: string): Promise<string | null> {
    const rows = (await this.rawQuery(
      `SELECT n.status, pp.nature_of_appointment natureOfAppointment
         FROM ${process.env.HRMS_DB_NAME}nosi_nosa n
         LEFT JOIN ${process.env.HRMS_DB_NAME}plantilla_positions pp ON pp._id = n.position_id_fk
        WHERE n.employee_id_fk = ? AND n.effectivity_date <= ?
        ORDER BY n.effectivity_date DESC, n.created_at DESC
        LIMIT 1;`,
      [employeeId, date]
    )) as { status: string; natureOfAppointment: string | null }[];
    if (rows.length === 0 || rows[0].status === 'inactive') return null;
    return rows[0].natureOfAppointment;
  }

  /**
   * Employee's SL balance as of the pass slip date, from sp_get_employee_ledger (the leave card).
   * Uses the last ledger row dated on or before the slip date. Errors are not swallowed: the slip stays
   * unposted and the nightly cron retries it, instead of guessing SL or VL.
   */
  private async getSickLeaveBalance(employeeId: string, companyId: string, date: string): Promise<number> {
    const result = await this.rawQuery(`CALL sp_get_employee_ledger(?,?,?)`, [employeeId, companyId, dayjs(date).year()]);
    const ledger = (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as LeaveLedger[];
    return sickLeaveBalanceAsOf(ledger, date);
  }

  async getUsedPassSlipsCountByEmployeeId(employeeId: string) {
    try {
      return {
        passSlipCount: parseInt(
          (
            await this.rawQuery(
              `
              SELECT count(pass_slip_id) usedPassSlipCount FROM pass_slip ps 
                INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id 
              WHERE ps.time_in IS NOT NULL AND ps.time_out IS NOT NULL 
              AND year(date_of_application) = year(now()) 
              AND month(date_of_application) = month(now()) 
              AND ps.employee_id_fk = ?;
      `,
              [employeeId]
            )
          )[0].usedPassSlipCount
        ),
      };
    } catch (error) {
      throw new InternalServerErrorException();
    }
  }

  async getAssignableSupervisorForPassSlip(employeeData: { orgId: string; employeeId: string }) {
    const employeeTempAssignment = (await this.rawQuery(
      `SELECT organization_id_fk orgId FROM ${process.env.HRMS_DB_NAME}employee_temporary_assignment WHERE employee_id_fk = ?`,
      [employeeData.employeeId]
    )) as { orgId: string }[];

    let officerOfTheDayId = await this.officerOfTheDayService.getOfficerOfTheDayOrgByOrgId(
      employeeTempAssignment.length > 0 ? employeeTempAssignment[0].orgId : employeeData.orgId
    );
    const employeeDetails = await this.employeeService.getBasicEmployeeDetails(employeeData.employeeId);
    const employeeAssignment = employeeDetails.assignment.name;
    const userRole = (await this.employeeService.getEmployeeDetails(employeeData.employeeId)).userRole;
    if (userRole === 'division_manager' || userRole === 'department_manager' || userRole === 'assistant_general_manager') {
      const supervisorId = await this.employeeService.getEmployeeSupervisorId(employeeData.employeeId);
      const supervisorOrgId = (await this.employeeService.getEmployeeDetails(supervisorId)).assignment.id;
      officerOfTheDayId = await this.officerOfTheDayService.getOfficerOfTheDayOrgByOrgId(supervisorOrgId);
      if (officerOfTheDayId === null && userRole === 'department_manager')
        officerOfTheDayId = await this.officerOfTheDayService.getOfficerOfTheDayOrgByOrgId(employeeDetails.assignment.id);
    }
    let officerOfTheDayName: string;
    if (officerOfTheDayId) officerOfTheDayName = (await this.employeeService.getEmployeeDetails(officerOfTheDayId)).employeeFullName;
    const employeeSupervisorId = await this.employeeService.getEmployeeSupervisorId(employeeData.employeeId);
    const employeeSupervisorName = (await this.employeeService.getEmployeeDetails(employeeSupervisorId)).employeeFullName;
    const supervisorAndOfficerOfTheDayArray =
      officerOfTheDayId !== null
        ? [
            { label: officerOfTheDayName, value: officerOfTheDayId },
            { label: employeeSupervisorName, value: employeeSupervisorId },
          ]
        : [{ label: employeeSupervisorName, value: employeeSupervisorId }];
    const supervisoryEmployees = await this.employeeService.getSupervisoryEmployeesForDropdown(employeeData.employeeId);
    const result = [
      ...supervisorAndOfficerOfTheDayArray,
      ...supervisoryEmployees,
      employeeAssignment === 'Building and Grounds, Transportation and Water Meter Maintenance Division'
        ? {
            label: 'Tampico, Agnes P. , MPA',
            value: '010a0d3a-5b3d-11ed-a08b-000c29f95a80',
          }
        : null,
      // HR pass slip approvers (EMS Settings > HR Pass Slip Approvers), never the applicant
      ...(await this.getHrPassSlipApproversForDropdown(employeeData.employeeId)),
    ];
    // separated employees (latest NOSI/NOSA 'inactive') cannot approve
    const candidates = result.filter((n) => n);
    const active = candidates.length
      ? ((await this.rawQuery(
          `SELECT _id id FROM ${process.env.HRMS_DB_NAME}employees WHERE _id IN (?) AND ${process.env.HRMS_DB_NAME}is_active_employee(_id, CURDATE()) = 1;`,
          [candidates.map((c) => c.value)]
        )) as { id: string }[])
      : [];
    const activeIds = new Set(active.map((a) => a.id));
    return candidates
      .filter((n) => activeIds.has(n.value))
      .filter((value, index, self) => index === self.findIndex((item) => item.value === value.value)); // one entry per approver
  }

  /** EMS Settings > HR Pass Slip Approvers (ems_settings name 'hr_pass_slip_approver') as dropdown options */
  private async getHrPassSlipApproversForDropdown(applicantId: string) {
    return (await this.rawQuery(
      `SELECT ${process.env.HRMS_DB_NAME}get_employee_fullname2(s.value) label, s.value value
         FROM ems_settings s
        WHERE s.name = 'hr_pass_slip_approver' AND s.deleted_at IS NULL AND s.value <> ?
        ORDER BY label`,
      [applicantId]
    )) as { label: string; value: string }[];
  }
}
