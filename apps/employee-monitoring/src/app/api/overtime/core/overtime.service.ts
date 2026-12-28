import {
  CancelOvertimeApplicationDto,
  CreateOvertimeDto,
  OvertimeAccomplishment,
  OvertimeApplication,
  OvertimeEmployee,
  OvertimeImmediateSupervisor,
  UpdateAllOvertimeAccomplishmentDto,
  UpdateOvertimeAccomplishmentByEmployeeDto,
  UpdateOvertimeAccomplishmentDto,
  UpdateOvertimeApplicationDto,
  UpdateOvertimeApprovalDto,
  WorkSuspensionType,
} from '@gscwd-api/models';
import { OvertimeHrsRendered, OvertimeStatus, ReportHalf, ScheduleBase, ScheduleShift } from '@gscwd-api/utils';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { truncate2 } from '../utils/truncate.util';
import dayjs = require('dayjs');
import { checkActualYear } from '../../../utils/actual-year.util';
import { httpStatusOf } from '../../../utils/http-status.util';
import { Between, DataSource, EntityManager, EntityMetadata, MoreThanOrEqual, IsNull } from 'typeorm';
import { EmployeeScheduleService } from '../../daily-time-record/components/employee-schedule/core/employee-schedule.service';
import { DailyTimeRecordService } from '../../daily-time-record/core/daily-time-record.service';
import { EmployeesService } from '../../employees/core/employees.service';
import { OvertimeAccomplishmentService } from '../components/overtime-accomplishment/core/overtime-accomplishment.service';
import { OvertimeApplicationService } from '../components/overtime-application/core/overtime-application.service';
import { OvertimeApprovalService } from '../components/overtime-approval/core/overtime-approval.service';
import { OvertimeEmployeeService } from '../components/overtime-employee/core/overtime-employee.service';
import { OvertimeImmediateSupervisorService } from '../components/overtime-immediate-supervisor/core/overtime-immediate-supervisor.service';
import { getDayRange1stHalf, getDayRange2ndHalf } from '@gscwd-api/utils';
import { WorkSuspensionService } from '../../work-suspension/core/work-suspension.service';

import { managementReason } from '../utils/overtime-management.util';
import {
  clipOvertimeStartToSuspension,
  OvertimeSuspensionSplit,
  REGULAR_OT_MULTIPLIER,
  splitOvertimeBySuspension,
  SUSPENSION_OT_MULTIPLIER,
} from '../utils/overtime-suspension.util';

import { validateOvertimeLogWindow } from '../utils/overtime-log-window.util';
/**
 * Nature of appointment of the employee ON the overtime date, not today: an employee promoted from job order to
 * casual (or casual / job order to permanent) keeps the earlier overtime in the earlier report.
 * - job order: the overtime row was paid by daily rate (no salary grade amount);
 * - otherwise: the position of the NOSI/NOSA in effect on that date; if that says job order or is missing, the current one.
 */
const natureOfAppointmentOnDate = (oe: string, plannedDate: string) => {
  const hrms = process.env.HRMS_DB_NAME;
  const current = `${hrms}get_nature_of_appointment_by_employee_id(${oe}.employee_id_fk)`;
  return `(CASE
      WHEN NULLIF(${oe}.daily_rate, 0) IS NOT NULL AND NULLIF(${oe}.salary_grade_amount, 0) IS NULL THEN 'job order'
      ELSE COALESCE(
        NULLIF((SELECT pp_at.nature_of_appointment
                  FROM ${hrms}nosi_nosa nn_at
                 INNER JOIN ${hrms}plantilla_positions pp_at ON pp_at._id = nn_at.position_id_fk
                 WHERE nn_at.employee_id_fk = ${oe}.employee_id_fk AND nn_at.effectivity_date <= DATE(${plannedDate})
                 ORDER BY nn_at.effectivity_date DESC, nn_at.created_at DESC LIMIT 1), 'job order'),
        ${current})
    END)`;
};

@Injectable()
export class OvertimeService {
  constructor(
    private readonly overtimeAccomplishmentService: OvertimeAccomplishmentService,
    private readonly overtimeEmployeeService: OvertimeEmployeeService,
    private readonly overtimeApplicationService: OvertimeApplicationService,
    private readonly overtimeImmediateSupervisorService: OvertimeImmediateSupervisorService,
    private readonly overtimeApprovalService: OvertimeApprovalService,
    private readonly employeeService: EmployeesService,
    private readonly employeeScheduleService: EmployeeScheduleService,
    private readonly dailyTimeRecordService: DailyTimeRecordService,
    private readonly dataSource: DataSource,
    private readonly workSuspensionService: WorkSuspensionService
  ) {}

  private async checkEmployeeHasOt(createOverTimeDto: CreateOvertimeDto) {
    const { employees, ...overtimeApplication } = createOverTimeDto;
    let message = '';
    await Promise.all(
      employees.map(async (employee) => {
        const { employeeHasOtForTheDay, employeeName } = (
          (await this.overtimeApplicationService.rawQuery(
            `
                SELECT if(ote.existingEmployeeOtCount > 0, true, false) employeeHasOtForTheDay,ote.employeeName employeeName
                FROM (SELECT count(*) existingEmployeeOtCount, ${process.env.HRMS_DB_NAME}get_employee_fullname2(oe.employee_id_fk) employeeName FROM overtime_application oa
                  INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id 
                  -- an employee removed from an overtime (by the manager / immediate supervisor) can be requested again
                  LEFT JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id
                WHERE 
                  oa.planned_date = ? AND (oa.status='pending' OR oa.status='approved') 
                  AND (oacc.status IS NULL OR oacc.status NOT IN ('removed by manager', 'removed by immediate supervisor')) 
                  AND oe.employee_id_fk = ?) ote; 
            `,
            [overtimeApplication.plannedDate, employee]
          )) as { employeeHasOtForTheDay: string; employeeName: string }[]
        )[0];

        if (employeeHasOtForTheDay !== '0') message += `• ${employeeName}\n`;
      })
    );
    if (message !== '')
      throw new ForbiddenException({ message: `These employees already applied overtime for ${overtimeApplication.plannedDate}:\n\n` + message });
  }

  /**
   * Employees (of `employeeIds`) at management level: plantilla position GM / AGM / Department Manager /
   * Division Manager, or OIC of an office / department / division head position.
   */
  /** Of the given employees, those separated: latest NOSI/NOSA record is 'inactive', effective on or before today. */
  async getSeparatedEmployeeIds(employeeIds: string[]): Promise<Set<string>> {
    if (!employeeIds || employeeIds.length === 0) return new Set();
    const hrms = process.env.HRMS_DB_NAME;
    const rows = (await this.overtimeApplicationService.rawQuery(
      `
        SELECT nn.employee_id_fk employeeId
          FROM ${hrms}nosi_nosa nn
         WHERE nn.employee_id_fk IN (?)
           AND nn.status = 'inactive'
           AND nn.effectivity_date <= CURDATE()
           AND nn.effectivity_date = (SELECT MAX(nn2.effectivity_date) FROM ${hrms}nosi_nosa nn2 WHERE nn2.employee_id_fk = nn.employee_id_fk);
      `,
      [employeeIds]
    )) as { employeeId: string }[];
    return new Set(rows.map((r) => r.employeeId));
  }

  async getManagementLevelEmployees(employeeIds: string[]): Promise<{ employeeId: string; employeeName: string; reason: string }[]> {
    if (!employeeIds || employeeIds.length === 0) return [];
    const hrms = process.env.HRMS_DB_NAME;
    const rows = (await this.overtimeApplicationService.rawQuery(
      `
        SELECT emp._id employeeId, ${hrms}get_employee_fullname2(emp._id) employeeName,
               pp.position_title positionTitle,
               emp.user_role userRole,
               IF(oic._id IS NULL, 0, 1) isOic
        FROM ${hrms}employees emp
          LEFT JOIN ${hrms}plantilla_positions pp ON pp.employee_id_fk = emp._id
          LEFT JOIN ${hrms}officer_in_charge oic ON oic.employee_id_fk = emp._id AND oic.with_rata = 1
        WHERE emp._id IN (?);
      `,
      [employeeIds]
    )) as { employeeId: string; employeeName: string; positionTitle: string | null; userRole: string | null; isOic: number | string }[];

    return rows
      .map((row) => ({ employeeId: row.employeeId, employeeName: row.employeeName, reason: managementReason(row) }))
      .filter((row) => row.reason !== null);
  }

  /**
   * OICs without RATA (officer_in_charge.with_rata = 0) of an office / department / division head position
   * of `orgId` or of an org under it (division → department → office). They are not management for overtime, so the supervisor of the org they are OIC of can pick
   * them even when their own plantilla position is in another org.
   */
  async getOicsWithoutRataOfOrg(orgId: string): Promise<{ value: string; label: string }[]> {
    const hrms = process.env.HRMS_DB_NAME;
    return (await this.overtimeApplicationService.rawQuery(
      `
        SELECT oic.employee_id_fk value, ${hrms}get_employee_fullname2(oic.employee_id_fk) label
          FROM ${hrms}officer_in_charge oic
          LEFT JOIN ${hrms}office_positions op ON op._id = oic.office_positions_id_fk
          LEFT JOIN ${hrms}department_positions dp ON dp._id = oic.department_positions_id_fk
          LEFT JOIN ${hrms}division_positions vp ON vp._id = oic.division_positions_id_fk
          LEFT JOIN ${hrms}divisions dv ON dv._id = vp.division_id_fk
          LEFT JOIN ${hrms}departments dt ON dt._id = COALESCE(dp.department_id_fk, dv.department_id_fk)
         WHERE oic.with_rata = 0
           AND ? IN (op.office_id_fk, vp.division_id_fk, dt._id, dt.office_id_fk);
      `,
      [orgId]
    )) as { value: string; label: string }[];
  }

  /** 403 when any listed employee is management level (no overtime pay for management). */
  private async checkNoManagementEmployees(employeeIds: string[]) {
    const management = await this.getManagementLevelEmployees(employeeIds);
    if (management.length > 0)
      throw new ForbiddenException({
        message: 'Management level employees cannot have overtime:\n\n' + management.map((m) => `• ${m.employeeName} (${m.reason})`).join('\n'),
      });
  }

  async createOvertime(createOverTimeDto: CreateOvertimeDto) {
    const plannedDateError = checkActualYear('Planned date', createOverTimeDto.plannedDate);
    if (plannedDateError) throw new HttpException(plannedDateError, HttpStatus.BAD_REQUEST);
    await this.checkNoManagementEmployees(createOverTimeDto.employees);
    await this.checkEmployeeHasOt(createOverTimeDto);
    const ois = createOverTimeDto.overtimeImmediateSupervisorId as unknown as string | { id: string } | null;
    await this.assertCanApplyAsImmediateSupervisor(typeof ois === 'string' ? ois : ois?.id ?? null);
    const result = await this.dataSource.transaction(async (entityManager: EntityManager) => {
      try {
        const { employees, ...overtimeApplication } = createOverTimeDto;

        let application;
        const { overtimeImmediateSupervisorId, employeeId, ...restOfOvertimeApplication } = overtimeApplication;
        const dmanagerId = await this.employeeService.getEmployeeSupervisorId(employeeId);
        if (overtimeImmediateSupervisorId !== null) {
          application = await this.overtimeApplicationService.createOvertimeApplication(
            { overtimeImmediateSupervisorId, ...restOfOvertimeApplication },
            entityManager
          );
        } else {
          //manager
          application = await this.overtimeApplicationService.createOvertimeApplication(
            { managerId: employeeId, ...restOfOvertimeApplication },
            entityManager
          );
          //2. insert to overtime approval (default status)
        }
        //1. insert to overtime application

        const approval = await this.overtimeApprovalService.createOvertimeApproval(
          {
            overtimeApplicationId: application,
            //managerId: dmanagerId,
            managerId: null,
          },
          entityManager
        );
        //3. insert to overtime employees
        const overtimeEmployees = await Promise.all(
          employees.map(async (employee) => {
            const overtimeEmployeeId = await this.overtimeEmployeeService.createOvertimeEmployees(
              {
                overtimeApplicationId: application,
                employeeId: employee,
              },
              entityManager
            );
            //4. insert to overtime accomplishment (default status)
            const accomplishment = await this.overtimeAccomplishmentService.createOvertimeAccomplishment(
              {
                overtimeEmployeeId,
                status: OvertimeStatus.PENDING,
              },
              entityManager
            );

            return { overtimeEmployeeId, accomplishment };
          })
        );
        return { application, approval, employees: overtimeEmployees };
      } catch (error) {
        console.log(error);
      }
    });
    return result;
  }

  async getOvertimeApplicationDetailByManagerIdAndId(managerId: string, id: string) {
    //1. get manager organization id
    const managerOrgId = (await this.employeeService.getEmployeeDetails(managerId)).assignment.id;
    //2. get employeeIds from organization id
    const employeesUnderOrgId = await this.employeeService.getEmployeesByOrgId(managerOrgId);
    const employeeIds = await Promise.all(
      employeesUnderOrgId.map(async (employee) => {
        return employee.value;
      })
    );
    // + overtimes filed by the manager's direct reports (only those overtimes, not every overtime of their employees)
    const directReports = await this.getDirectReportFilers(managerId);

    //3. get overtime employee ids for approval
    const overtimeApplication = await this.overtimeApplicationService.getOvertimeApplicationByEmployeeIdsAndOvertimeId(employeeIds, id, directReports);

    const { employeeId, overtimeApplicationId, ...rest } = overtimeApplication;
    const immediateSupervisorName = (await this.employeeService.getEmployeeDetails(employeeId)).employeeFullName;
    const employees = (await this.overtimeEmployeeService
      .crud()
      .findAll({ find: { select: { employeeId: true }, where: { overtimeApplicationId: { id: overtimeApplicationId } } } })) as {
      employeeId: string;
    }[];

    const employeesWithDetails = await Promise.all(
      employees.map(async (employee) => {
        const { employeeId } = employee;
        const employeeDetail = await this.employeeService.getEmployeeDetails(employeeId);
        const { assignment, employeeFullName, companyId, photoUrl } = employeeDetail;

        const overtime = (
          await this.employeeScheduleService.rawQuery(
            `
            SELECT 
             oa.overtime_accomplishment overtimeAccomplishmentId,
             IF(accomplishments IS NOT NULL,true,false) isAccomplishmentSubmitted,
             oa.approved_by approvedBy,
             DATE_FORMAT(oa.date_approved, '%Y-%m-%d %H:%i%:%s') dateApproved, 
             oa.status status 
              FROM overtime_accomplishment oa 
              INNER JOIN overtime_employee oe ON oe.overtime_employee_id = oa.overtime_employee_id_fk 
            WHERE oe.employee_id_fk = ? AND oe.overtime_application_id_fk = ?;`,
            [employeeId, overtimeApplication.overtimeApplicationId]
          )
        )[0];

        const { isAccomplishmentSubmitted, status, overtimeAccomplishmentId, approvedBy, dateApproved } = overtime;

        const encodedHours = await this.getOvertimeEmployeeEncodedHours(employeeId, overtimeApplicationId);

        const _approvedBy =
          approvedBy === null || approvedBy === '' ? null : (await this.employeeService.getEmployeeDetails(approvedBy)).employeeFullName;

        return {
          employeeId,
          companyId,
          overtimeAccomplishmentId,
          fullName: employeeFullName,
          positionTitle: assignment.positionTitle,
          avatarUrl: photoUrl,
          assignment: assignment.name,
          isAccomplishmentSubmitted,
          accomplishmentStatus: status,
          encodedHours,
          approvedBy: _approvedBy,
        };
      })
    );
    return { id: overtimeApplicationId, ...rest, immediateSupervisorName, employees: employeesWithDetails };
  }

  async getOvertimeApplicationsForManagerApprovalCount(managerId: string) {
    //1. get manager organization id
    const managerOrgId = (await this.employeeService.getEmployeeDetails(managerId)).assignment.id;
    //2. get employeeIds from organization id
    const employees = await this.employeeService.getEmployeesByOrgId(managerOrgId);
    const employeeIds = employees.map((emp) => emp.value);
    // + overtimes filed by the manager's direct reports (only those overtimes)
    const directReports = await this.getDirectReportFilers(managerId);

    const count = (
      await this.overtimeApplicationService.rawQuery(
        `
        SELECT COUNT(DISTINCT oa.overtime_application_id) countForApprovalOT 
        FROM overtime_application oa 
          INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id 
          LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
        WHERE oa.overtime_application_id 
        NOT IN (SELECT overtime_application_id FROM overtime_application WHERE manager_id_fk = ? ) 
        AND (oe.employee_id_fk IN (?) OR COALESCE(ois.employee_id_fk, oa.manager_id_fk) IN (?)) AND planned_date >= date_add(NOW(), INTERVAL -60 DAY) 
        AND oa.status = 'pending' ;
        `,
        [managerId, employeeIds.length ? employeeIds : [''], directReports.length ? directReports : ['']]
      )
    )[0].countForApprovalOT;
    return parseInt(count);
  }

  async getOvertimeApplicationsForApprovalV2(managerId: string) {
    //1. get manager organization id
    const managerOrgId = (await this.employeeService.getBasicEmployeeDetails(managerId)).assignment.id;
    //check if officer of the day/uncomment below if rules change again for officer of the day approval;
    const officerOfTheDayOrgs = [];

    //2. get employeeIds from organization id

    const employeesUnderOrgId = await this.employeeService.getEmployeesByOrgId(managerOrgId);

    const employeeIds = (
      await Promise.all(
        employeesUnderOrgId.map(async (employee) => {
          return employee.value;
        })
      )
    ).filter((val) => {
      return val !== managerId;
    });
    // + overtimes filed by employees whose supervisor is this manager (e.g. the org's own manager is separated)
    const directReports = await this.getDirectReportFilers(managerId);

    //3. get overtime employee ids for approval
    const overtimeApplications = await this.overtimeApplicationService.getOvertimeApplicationsByEmployeeIds(employeeIds, managerId, directReports);

    const overtimeApplicationsWithSupervisorName = await Promise.all(
      overtimeApplications.map(async (overtimeApplication) => {
        const { employeeId, overtimeApplicationId, ...rest } = overtimeApplication;
        const immediateSupervisorName = (await this.getBasicEmployeeDetailsOrFallback(employeeId)).employeeFullName;

        const employees = (await this.overtimeEmployeeService.crud().findAll({
          find: {
            select: { employeeId: true },
            where: { overtimeApplicationId: { id: overtimeApplicationId } },
            order: { overtimeApplicationId: { plannedDate: 'DESC', status: 'DESC' } },
          },
        })) as {
          employeeId: string;
        }[];

        const employeesWithDetails = await Promise.all(
          employees.map(async (employee) => {
            const { employeeId } = employee;
            const employeeDetail = await this.getBasicEmployeeDetailsOrFallback(employeeId);

            const { assignment, employeeFullName, companyId, photoUrl } = employeeDetail;

            const { isAccomplishmentSubmitted, status, overtimeAccomplishmentId } = (
              await this.employeeScheduleService.rawQuery(
                `
            SELECT oa.overtime_accomplishment overtimeAccomplishmentId, IF(accomplishments IS NOT NULL,true,false) isAccomplishmentSubmitted, oa.status status 
              FROM overtime_accomplishment oa 
              INNER JOIN overtime_employee oe ON oe.overtime_employee_id = oa.overtime_employee_id_fk 
            WHERE oe.employee_id_fk = ? AND oe.overtime_application_id_fk = ?;`,
                [employeeId, overtimeApplication.overtimeApplicationId]
              )
            )[0] ?? { isAccomplishmentSubmitted: false, status: null, overtimeAccomplishmentId: null };

            const overtimeEmployeeEncodedHours = await this.getOvertimeEmployeeEncodedHours(employeeId, overtimeApplicationId);

            return {
              employeeId,
              companyId,
              overtimeAccomplishmentId,
              fullName: employeeFullName,
              positionTitle: assignment.positionTitle,
              avatarUrl: photoUrl,
              assignment: assignment.name,
              isAccomplishmentSubmitted,
              accomplishmentStatus: status,
              encodedHours: overtimeEmployeeEncodedHours,
            };
          })
        );

        return { id: overtimeApplicationId, ...rest, immediateSupervisorName, employees: employeesWithDetails };
      })
    );
    return overtimeApplicationsWithSupervisorName;
  }

  async getOvertimeApplicationsForApproval(managerId: string) {
    //
    //1. get manager organization id
    const managerOrgId = (await this.employeeService.getEmployeeDetails(managerId)).assignment.id;
    //2. get employeeIds from organization id
    const employeesUnderOrgId = await this.employeeService.getEmployeesByOrgId(managerOrgId);

    const employeeIds = await Promise.all(
      employeesUnderOrgId.map(async (employee) => {
        return employee.value;
      })
    );

    //3. get overtime employee ids for approval
    const pendingOvertimeApplications = await this.overtimeApplicationService.getOvertimeApplicationsByEmployeeIdsByStatus(
      employeeIds,
      OvertimeStatus.PENDING
    );

    const approvedOvertimeApplications = await this.overtimeApplicationService.getOvertimeApplicationsByEmployeeIdsByStatus(
      employeeIds,
      OvertimeStatus.APPROVED
    );

    const disapprovedOvertimeApplications = await this.overtimeApplicationService.getOvertimeApplicationsByEmployeeIdsByStatus(
      employeeIds,
      OvertimeStatus.DISAPPROVED
    );

    const approvedOvertimeApplicationsWithSupervisorName = await Promise.all(
      approvedOvertimeApplications.map(async (overtimeApplication) => {
        const { employeeId, overtimeApplicationId, ...rest } = overtimeApplication;
        const immediateSupervisorName = (await this.employeeService.getEmployeeDetails(employeeId)).employeeFullName;
        const employees = (await this.overtimeEmployeeService
          .crud()
          .findAll({ find: { select: { employeeId: true }, where: { overtimeApplicationId: { id: overtimeApplicationId } } } })) as {
          employeeId: string;
        }[];

        const employeesWithDetails = await Promise.all(
          employees.map(async (employee) => {
            const { employeeId } = employee;
            const employeeDetail = await this.employeeService.getEmployeeDetails(employeeId);
            const { assignment, employeeFullName, companyId, photoUrl } = employeeDetail;
            return {
              employeeId,
              companyId,
              fullName: employeeFullName,
              positionTitle: assignment.positionTitle,
              avatarUrl: photoUrl,
              assignment: assignment.name,
            };
          })
        );
        return { id: overtimeApplicationId, ...rest, immediateSupervisorName, employees: employeesWithDetails };
      })
    );

    const pendingOvertimeApplicationsWithSupervisorName = await Promise.all(
      pendingOvertimeApplications.map(async (overtimeApplication) => {
        const { employeeId, overtimeApplicationId, ...rest } = overtimeApplication;
        const immediateSupervisorName = (await this.employeeService.getEmployeeDetails(employeeId)).employeeFullName;
        const employees = (await this.overtimeEmployeeService
          .crud()
          .findAll({ find: { select: { employeeId: true }, where: { overtimeApplicationId: { id: overtimeApplicationId } } } })) as {
          employeeId: string;
        }[];

        const employeesWithDetails = await Promise.all(
          employees.map(async (employee) => {
            const { employeeId } = employee;
            const employeeDetail = await this.employeeService.getEmployeeDetails(employeeId);
            const { assignment, employeeFullName, companyId, photoUrl } = employeeDetail;
            return {
              employeeId,
              companyId,
              fullName: employeeFullName,
              positionTitle: assignment.positionTitle,
              avatarUrl: photoUrl,
              assignment: assignment.name,
            };
          })
        );
        return { id: overtimeApplicationId, ...rest, immediateSupervisorName, employees: employeesWithDetails };
      })
    );

    const disapprovedOvertimeApplicationsWithSupervisorName = await Promise.all(
      disapprovedOvertimeApplications.map(async (overtimeApplication) => {
        const { employeeId, overtimeApplicationId, ...rest } = overtimeApplication;
        const immediateSupervisorName = (await this.employeeService.getEmployeeDetails(employeeId)).employeeFullName;
        const employees = (await this.overtimeEmployeeService
          .crud()
          .findAll({ find: { select: { employeeId: true }, where: { overtimeApplicationId: { id: overtimeApplicationId } } } })) as {
          employeeId: string;
        }[];

        const employeesWithDetails = await Promise.all(
          employees.map(async (employee) => {
            const { employeeId } = employee;
            const employeeDetail = await this.employeeService.getEmployeeDetails(employeeId);
            const { assignment, employeeFullName, companyId, photoUrl } = employeeDetail;
            return {
              employeeId,
              companyId,
              fullName: employeeFullName,
              positionTitle: assignment.positionTitle,
              avatarUrl: photoUrl,
              assignment: assignment.name,
            };
          })
        );
        return { id: overtimeApplicationId, ...rest, immediateSupervisorName, employees: employeesWithDetails };
      })
    );
    return {
      forApproval: pendingOvertimeApplicationsWithSupervisorName,
      completed: { approved: approvedOvertimeApplicationsWithSupervisorName, disapproved: disapprovedOvertimeApplicationsWithSupervisorName },
    };
  }

  async getOvertimeApplicationsByManagerIdAndStatus(id: string, status: OvertimeStatus) {
    const overtimeApplication = (await this.overtimeApplicationService.crud().findAll({
      find: {
        select: {
          id: true,
          plannedDate: true,
          estimatedHours: true,
          purpose: true,
          status: true,
          managerId: true,
        },
        where: { managerId: id, status },
        relations: {},
        order: { plannedDate: 'DESC' },
      },
    })) as OvertimeApplication[];

    const overtimeApplicationsWithApprovals = await Promise.all(
      overtimeApplication.map(async (otApplication) => {
        const { id } = otApplication;

        const { dateApproved, remarks, approvedBy } = (
          await this.overtimeApprovalService.rawQuery(
            `SELECT date_approved dateApproved, approved_by approvedBy, remarks FROM overtime_approval WHERE overtime_application_id_fk = ?`,
            [id]
          )
        )[0];

        const _approvedBy = approvedBy !== null ? (await this.employeeService.getEmployeeDetails(approvedBy)).employeeFullName : null;

        return { ...otApplication, dateApproved, approvedBy: _approvedBy, remarks };
      })
    );
    return overtimeApplicationsWithApprovals;
  }

  async getOvertimeApplicationsBySupervisorIdAndStatus(id: string, status: OvertimeStatus) {
    const overtimeApplication = (await this.overtimeApplicationService.crud().findAll({
      find: {
        select: {
          id: true,
          createdAt: true,
          plannedDate: true,
          estimatedHours: true,
          purpose: true,
          status: true,
          overtimeImmediateSupervisorId: { employeeId: true },
        },
        // the supervisor row is soft deleted once removed (2-month report window): include it, but not deleted overtimes
        where: {
          overtimeImmediateSupervisorId: { id },
          status,
          plannedDate: MoreThanOrEqual(dayjs().subtract(60, 'day').toDate()),
          deletedAt: IsNull(),
        },
        withDeleted: true,
        relations: { overtimeImmediateSupervisorId: true },
        order: { plannedDate: 'DESC' },
      },
    })) as OvertimeApplication[];

    const overtimeApplicationsWithApprovals = await Promise.all(
      overtimeApplication.map(async (otApplication) => {
        const { id } = otApplication;

        const { dateApproved, remarks, approvedBy } = (
          await this.overtimeApprovalService.rawQuery(
            `SELECT date_approved dateApproved, approved_by approvedBy, remarks FROM overtime_approval WHERE overtime_application_id_fk = ?`,
            [id]
          )
        )[0];

        const _approvedBy = approvedBy !== null ? (await this.employeeService.getEmployeeDetails(approvedBy)).employeeFullName : null;

        return { ...otApplication, dateApproved, approvedBy: _approvedBy, remarks };
      })
    );

    return overtimeApplicationsWithApprovals;
  }

  async getOvertimeEmployeeDetails(overtimeApplications: OvertimeApplication[]) {
    return await Promise.all(
      overtimeApplications.map(async (overtime) => {
        const { overtimeImmediateSupervisorId, ...rest } = overtime;

        const employees = (await this.overtimeEmployeeService.crud().findAll({
          find: {
            select: { employeeId: true },
            where: { overtimeApplicationId: { id: overtime.id } },
          },
        })) as { employeeId: string }[];

        const immediateSupervisorName = await this.immediateSupervisorName(overtime.id, overtimeImmediateSupervisorId, rest.managerId);

        const employeesDetails = (await Promise.all(
          employees.map(async (employee) => {
            const { employeeId } = employee;

            const employeeDetails = await this.employeeService.getBasicEmployeeDetailsByEmployeeId(employeeId);
            const employeeSchedules = await this.employeeScheduleService.getAllEmployeeSchedules(employeeId);
            const scheduleBase = employeeSchedules !== null ? employeeSchedules[0].scheduleBase : null;

            const { isAccomplishmentSubmitted, status } = (
              await this.employeeScheduleService.rawQuery(
                `
            SELECT IF(accomplishments IS NOT NULL,true,false) isAccomplishmentSubmitted, oa.status status
              FROM overtime_accomplishment oa 
              INNER JOIN overtime_employee oe ON oe.overtime_employee_id = oa.overtime_employee_id_fk 
            WHERE oe.employee_id_fk = ? AND oe.overtime_application_id_fk = ?;`,
                [employeeId, overtime.id]
              )
            )[0];

            const { companyId, employeeFullName, positionTitle, assignment, photoUrl } = employeeDetails;
            return {
              employeeId,
              companyId,
              fullName: employeeFullName,
              positionTitle,
              scheduleBase,
              avatarUrl: photoUrl,
              assignment: assignment.name,
              isAccomplishmentSubmitted,
              accomplishmentStatus: status,
            };
          })
        )) as [];

        return { ...rest, immediateSupervisorName, employees: employeesDetails };
      })
    );
  }

  async getOvertimeApplicationsByManagerId(managerId: string) {
    try {
      const employeeId = await this.overtimeApplicationService.crud().findOneOrNull({ find: { select: { managerId: true }, where: { managerId } } });

      if (employeeId.managerId === null) throw new NotFoundException();

      const supervisorId = await this.employeeService.getEmployeeSupervisorId(employeeId.managerId);

      const supervisorName = (await this.employeeService.getEmployeeDetails(supervisorId)).employeeFullName;

      const approvedOvertimes = await this.getOvertimeApplicationsByManagerIdAndStatus(managerId, OvertimeStatus.APPROVED);

      const forApprovalOvertimes = await this.getOvertimeApplicationsByManagerIdAndStatus(managerId, OvertimeStatus.PENDING);

      const cancelledOvertimes = await this.getOvertimeApplicationsByManagerIdAndStatus(managerId, OvertimeStatus.CANCELLED);

      const disapprovedOvertimes = await this.getOvertimeApplicationsByManagerIdAndStatus(managerId, OvertimeStatus.DISAPPROVED);

      const completedOvertimes = [...approvedOvertimes, ...cancelledOvertimes, ...disapprovedOvertimes].sort((a, b) =>
        a.plannedDate > b.plannedDate ? -1 : a.plannedDate < b.plannedDate ? 1 : 0
      );

      const approvedOvertimesWithEmployees = await this.getOvertimeEmployeeDetails(completedOvertimes);
      const forApprovalOvertimesWithEmployees = await this.getOvertimeEmployeeDetails(forApprovalOvertimes);

      return {
        supervisorName,
        overtimes: [...approvedOvertimesWithEmployees, ...forApprovalOvertimesWithEmployees].sort((a, b) =>
          a.status > b.status ? -1 : a.status < b.status ? 1 : 0
        ),
      };
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getOvertimeApplicationsByImmediateSupervisorId(id: string) {
    try {
      const employeeId = await this.overtimeImmediateSupervisorService.crud().findOne({ find: { select: { employeeId: true }, where: { id }, withDeleted: true } });

      const supervisorId = await this.employeeService.getEmployeeSupervisorId(employeeId.employeeId);

      const supervisorName = (await this.employeeService.getBasicEmployeeDetails(supervisorId)).employeeFullName;

      const approvedOvertimes = await this.getOvertimeApplicationsBySupervisorIdAndStatus(id, OvertimeStatus.APPROVED);

      const forApprovalOvertimes = await this.getOvertimeApplicationsBySupervisorIdAndStatus(id, OvertimeStatus.PENDING);

      const cancelledOvertimes = await this.getOvertimeApplicationsBySupervisorIdAndStatus(id, OvertimeStatus.CANCELLED);

      const disapprovedOvertimes = await this.getOvertimeApplicationsBySupervisorIdAndStatus(id, OvertimeStatus.DISAPPROVED);

      const completedOvertimes = [...approvedOvertimes, ...cancelledOvertimes, ...disapprovedOvertimes].sort((a, b) =>
        a.plannedDate > b.plannedDate ? -1 : a.plannedDate < b.plannedDate ? 1 : 0
      );

      const approvedOvertimesWithEmployees = await this.getOvertimeEmployeeDetails(completedOvertimes);
      const forApprovalOvertimesWithEmployees = await this.getOvertimeEmployeeDetails(forApprovalOvertimes);

      const statusPriority = {
        pending: 0, // highest priority → top
        approved: 1, // middle
        cancelled: 2, // lowest priority → bottom
        disapproved: 3,
      };

      return {
        supervisorName,
        overtimes: [...approvedOvertimesWithEmployees, ...forApprovalOvertimesWithEmployees].sort((a, b) => {
          if (statusPriority[a.status] !== statusPriority[b.status]) {
            return statusPriority[a.status] - statusPriority[b.status];
          }
          return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        }),
      };
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getOvertimeApplications() {
    try {
      const overtimes = (
        (await this.overtimeApplicationService.crud().findAll({
          find: {
            select: {
              id: true,
              plannedDate: true,
              estimatedHours: true,
              purpose: true,
              status: true,
              overtimeImmediateSupervisorId: { employeeId: true },
              managerId: true,
            },
            where: {
              createdAt: Between(
                dayjs(dayjs().subtract(2, 'month').format('YYYY-MM') + '-01').toDate(),
                dayjs(dayjs().format('YYYY-MM') + '-' + dayjs().daysInMonth()).toDate()
              ),
            },
            order: { plannedDate: 'DESC', status: 'DESC' },
            relations: { overtimeImmediateSupervisorId: true },
          },
        })) as OvertimeApplication[]
      ).map((oa) => {
        const { plannedDate, ...restOfOa } = oa;
        return { plannedDate: dayjs(plannedDate).format('YYYY-MM-DD'), ...restOfOa };
      });

      const result = await Promise.all(
        overtimes.map(async (overtime, idx) => {
          const { overtimeImmediateSupervisorId, ...rest } = overtime;
          const overtimeId = rest.id;

          const overtimeApproval = (
            await this.overtimeApplicationService.rawQuery(
              `SELECT approved_by approvedBy, DATE_FORMAT(date_approved, '%Y-%m-%d %H:%i:%s') dateApproved 
              FROM overtime_approval WHERE overtime_application_id_fk = ?;`,
              [rest.id]
            )
          )[0] as { approvedBy: string; dateApproved: Date };
          const { approvedBy, dateApproved } = overtimeApproval;
          const employees = (await this.overtimeEmployeeService.crud().findAll({
            find: {
              select: { employeeId: true },
              where: { overtimeApplicationId: { id: rest.id } },
            },
          })) as { employeeId: string }[];

          const _approvedBy = approvedBy === null ? null : (await this.employeeService.getBasicEmployeeDetails(approvedBy)).employeeFullName;

          const immediateSupervisorName = await this.immediateSupervisorName(overtime.id, overtimeImmediateSupervisorId, overtime.managerId);

          const _employeesDetails = (await Promise.all(
            employees.map(async (employee) => {
              const { employeeId } = employee;

              const employeeDetails = await this.employeeService.getBasicEmployeeDetails(employeeId);

              const employeeSchedules = await this.employeeScheduleService.getAllEmployeeSchedules(employeeId);

              const scheduleBase = employeeSchedules !== null && employeeSchedules.length > 0 ? employeeSchedules[0].scheduleBase : null;

              const { companyId, employeeFullName, positionTitle, assignment, photoUrl } = employeeDetails;
              const { isAccomplishmentSubmitted, status } = (
                await this.employeeScheduleService.rawQuery(
                  `
              SELECT IF(accomplishments IS NOT NULL,true,false) isAccomplishmentSubmitted, oa.status status 
                FROM overtime_accomplishment oa 
                INNER JOIN overtime_employee oe ON oe.overtime_employee_id = oa.overtime_employee_id_fk 
              WHERE oe.employee_id_fk = ? AND oe.overtime_application_id_fk = ?;`,
                  [employeeId, overtime.id]
                )
              )[0];

              return {
                employeeId,
                companyId,
                fullName: employeeFullName,
                positionTitle,
                scheduleBase,
                avatarUrl: photoUrl,
                assignment: assignment.name,
                isAccomplishmentSubmitted,
                accomplishmentStatus: status,
              };
            })
          )) as unknown[];

          return { ...rest, approvedBy: _approvedBy, dateApproved, immediateSupervisorName, employees: _employeesDetails };
        })
      );
      return result;
    } catch (error) {
      console.log(error);
      throw new NotFoundException(error.message);
    }
  }

  /**
   * Name of the immediate supervisor who filed the overtime. Removed supervisors are soft deleted, so the relation
   * comes back null for their overtimes: read the supervisor row including deleted ones, then fall back to the manager.
   * Never throws (one bad row used to fail the whole list with 404).
   */
  private async immediateSupervisorName(
    overtimeApplicationId: string,
    supervisor: { employeeId?: string } | null | undefined,
    managerId?: string | null
  ) {
    let employeeId = supervisor?.employeeId ?? null;
    if (!employeeId) {
      const row = (
        (await this.overtimeApplicationService.rawQuery(
          `SELECT ois.employee_id_fk employeeId FROM overtime_application oa
             INNER JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk
            WHERE oa.overtime_application_id = ?;`,
          [overtimeApplicationId]
        )) as { employeeId: string }[]
      )[0];
      employeeId = row?.employeeId ?? managerId ?? null;
    }
    if (!employeeId) return null;
    try {
      return await this.employeeService.getEmployeeName(employeeId);
    } catch {
      return null;
    }
  }

  async getOvertimeApplicationsByMonth(yearMonth: string) {
    try {
      const overtimes = (
        (await this.overtimeApplicationService.crud().findAll({
          find: {
            select: {
              id: true,
              plannedDate: true,
              estimatedHours: true,
              purpose: true,
              status: true,
              overtimeImmediateSupervisorId: { employeeId: true },
              managerId: true,
            },
            where: {
              plannedDate: Between(dayjs(yearMonth + '-01').toDate(), dayjs(yearMonth + '-' + dayjs(yearMonth + '-01').daysInMonth()).toDate()),
            },
            order: { plannedDate: 'DESC', status: 'DESC' },
            relations: { overtimeImmediateSupervisorId: true },
          },
        })) as OvertimeApplication[]
      ).map((oa) => {
        const { plannedDate, ...restOfOa } = oa;
        return { plannedDate: dayjs(plannedDate).format('YYYY-MM-DD'), ...restOfOa };
      });

      const result = await Promise.all(
        overtimes.map(async (overtime, idx) => {
          const { overtimeImmediateSupervisorId, ...rest } = overtime;
          const overtimeId = rest.id;

          const overtimeApproval = (
            await this.overtimeApplicationService.rawQuery(
              `SELECT approved_by approvedBy, DATE_FORMAT(date_approved, '%Y-%m-%d %H:%i:%s') dateApproved 
              FROM overtime_approval WHERE overtime_application_id_fk = ?;`,
              [rest.id]
            )
          )[0] as { approvedBy: string; dateApproved: Date };
          const { approvedBy, dateApproved } = overtimeApproval;
          const employees = (await this.overtimeEmployeeService.crud().findAll({
            find: {
              select: { employeeId: true },
              where: { overtimeApplicationId: { id: rest.id } },
            },
          })) as { employeeId: string }[];

          const _approvedBy = approvedBy === null ? null : (await this.employeeService.getBasicEmployeeDetails(approvedBy)).employeeFullName;

          const immediateSupervisorName = await this.immediateSupervisorName(overtime.id, overtimeImmediateSupervisorId, overtime.managerId);

          const _employeesDetails = (await Promise.all(
            employees.map(async (employee) => {
              const { employeeId } = employee;

              const employeeDetails = await this.employeeService.getBasicEmployeeDetails(employeeId);

              const employeeSchedules = await this.employeeScheduleService.getAllEmployeeSchedules(employeeId);

              const scheduleBase = employeeSchedules !== null && employeeSchedules.length > 0 ? employeeSchedules[0].scheduleBase : null;

              const { companyId, employeeFullName, positionTitle, assignment, photoUrl } = employeeDetails;
              const { isAccomplishmentSubmitted, status } = (
                await this.employeeScheduleService.rawQuery(
                  `
              SELECT IF(accomplishments IS NOT NULL,true,false) isAccomplishmentSubmitted, oa.status status 
                FROM overtime_accomplishment oa 
                INNER JOIN overtime_employee oe ON oe.overtime_employee_id = oa.overtime_employee_id_fk 
              WHERE oe.employee_id_fk = ? AND oe.overtime_application_id_fk = ?;`,
                  [employeeId, overtime.id]
                )
              )[0];

              return {
                employeeId,
                companyId,
                fullName: employeeFullName,
                positionTitle,
                scheduleBase,
                avatarUrl: photoUrl,
                assignment: assignment.name,
                isAccomplishmentSubmitted,
                accomplishmentStatus: status,
              };
            })
          )) as unknown[];

          return { ...rest, approvedBy: _approvedBy, dateApproved, immediateSupervisorName, employees: _employeesDetails };
        })
      );
      return result;
    } catch (error) {
      console.log(error);
      throw new NotFoundException(error.message);
    }
  }

  async getImmediateSupervisorList() {
    const supervisors = (await this.overtimeImmediateSupervisorService
      .crud()
      .findAll({ find: { select: { id: true, employeeId: true } } })) as OvertimeImmediateSupervisor[];
    const activeIds = await this.getActiveEmployeeIds(supervisors.map((s) => s.employeeId));
    // temporarily reassigned personnel are not overtime immediate supervisors while reassigned
    const reassigned = new Set<string>();
    for (const supervisor of supervisors)
      if (await this.getActiveTemporaryReassignmentDate(supervisor.employeeId)) reassigned.add(supervisor.employeeId);

    const employeeList = await Promise.all(
      // separated employees (latest NOSI/NOSA 'inactive') are not listed
      supervisors
        .filter((supervisor) => activeIds.has(supervisor.employeeId) && !reassigned.has(supervisor.employeeId))
        .map(async (supervisor) => {
          const { employeeId, id } = supervisor;
          const employeeDetails = await this.employeeService.getEmployeeDetails(employeeId);

          const { assignment, employeeFullName, photoUrl } = employeeDetails;
          return {
            id,
            immediateSupervisorName: employeeFullName,
            positionTitle: assignment.positionTitle,
            assignment: assignment.name,
            avatarUrl: photoUrl,
          };
        })
    );
    return employeeList;
  }

  async getOvertimeDetailsForSummary(employeeId: string, companyId: string, overtimeApplicationId: string) {
    try {
      const overtimeDetails = (await this.overtimeAccomplishmentService.crud().findOne({
        find: {
          where: { overtimeEmployeeId: { employeeId, overtimeApplicationId: { id: overtimeApplicationId } } },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
        },
      })) as OvertimeAccomplishment;

      const { createdAt, updatedAt, deletedAt, ...rest } = overtimeDetails;
      const { id, ...restOfOvertimeApplication } = overtimeDetails.overtimeEmployeeId.overtimeApplicationId;

      let didFaceScan = null;
      let dtr = null;

      dtr = await this.dailyTimeRecordService.getDtrByCompanyIdAndDay({
        companyId: companyId,
        date: dayjs(overtimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate).toDate(),
      });

      const employeeSchedule = await this.employeeScheduleService.getEmployeeScheduleByDtrDate(
        employeeId,
        dayjs(overtimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate).toDate()
      );

      const restDays: string[] = employeeSchedule !== null ? employeeSchedule.schedule.restDaysNumbers.split(', ') : [];

      const scheduleBase = employeeSchedule !== null ? employeeSchedule.schedule.scheduleBase : null;

      if (scheduleBase === ScheduleBase.OFFICE) {
        didFaceScan = await this.dailyTimeRecordService.getHasIvms({
          companyId: companyId.replace('-', ''),
          entryDate: rest.overtimeEmployeeId.overtimeApplicationId.plannedDate,
        });
        if (didFaceScan) {
          dtr = await this.dailyTimeRecordService.getDtrByCompanyIdAndDay({
            companyId: companyId,
            date: dayjs(overtimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate).toDate(),
          });
        }
      }

      const updatedOvertimeDetails = (await this.overtimeAccomplishmentService.crud().findOne({
        find: {
          select: {
            id: true,
            encodedTimeIn: true,
            encodedTimeOut: true,
            accomplishments: true,
            actualHrs: true,
            approvedBy: true,
            status: true,
            remarks: true,
            overtimeEmployeeId: { id: true, overtimeApplicationId: { estimatedHours: true, plannedDate: true } },
          },
          where: { overtimeEmployeeId: { employeeId, overtimeApplicationId: { id: overtimeApplicationId } } },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
        },
      })) as OvertimeAccomplishment;
      // work suspension day: count from the suspension start (hours before it are regular duty)
      updatedOvertimeDetails.encodedTimeIn = await this.getSuspensionAdjustedOvertimeStart(
        employeeId,
        updatedOvertimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate,
        updatedOvertimeDetails.encodedTimeIn,
        updatedOvertimeDetails.encodedTimeOut
      );
      const { overtimeEmployeeId, ...restOfUpdatedOvertime } = updatedOvertimeDetails;
      const estimatedHours = overtimeEmployeeId.overtimeApplicationId.estimatedHours;

      let computedEncodedHours = null;
      const plannedDate = updatedOvertimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate;

      if (updatedOvertimeDetails.encodedTimeIn !== null && updatedOvertimeDetails.encodedTimeOut !== null) {
        if (restDays.includes(dayjs(plannedDate).day().toString())) {
          computedEncodedHours =
            ((dayjs(updatedOvertimeDetails.encodedTimeOut).diff(dayjs(updatedOvertimeDetails.encodedTimeIn), 'minute') / 60 + Number.EPSILON) * 100) /
            100;
          computedEncodedHours = Math.round((computedEncodedHours + Number.EPSILON) * 100) / 100;
        } else {
          //get overtime after schedule
          computedEncodedHours =
            ((dayjs(updatedOvertimeDetails.encodedTimeOut).diff(dayjs(updatedOvertimeDetails.encodedTimeIn), 'minute') / 60 + Number.EPSILON) * 100) /
            100;
          computedEncodedHours = Math.round((computedEncodedHours + Number.EPSILON) * 100) / 100;
        }
        if (computedEncodedHours > 4) computedEncodedHours = this.getComputedHours(computedEncodedHours);
      }

      return {
        ...restOfUpdatedOvertime,
        plannedDate,
        didFaceScan,
        estimatedHours: estimatedHours === null ? null : estimatedHours,
        computedEncodedHours: computedEncodedHours > 0 ? computedEncodedHours : 0,
      };
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async getOvertimeEmployeeEncodedHours(employeeId: string, overtimeApplicationId: string) {
    try {
      const overtimeEmployee = await this.overtimeEmployeeService
        .crud()
        .findOneOrNull({ find: { where: { employeeId, overtimeApplicationId: { id: overtimeApplicationId } } } });

      const overtimeAccomplishment = await this.overtimeAccomplishmentService
        .crud()
        .findOneOrNull({ find: { where: { overtimeEmployeeId: { id: overtimeEmployee.id } } } });

      let computedEncodedHours = null;

      if (overtimeAccomplishment.encodedTimeIn !== null && overtimeAccomplishment.encodedTimeOut !== null) {
        computedEncodedHours =
          ((dayjs(overtimeAccomplishment.encodedTimeOut).diff(dayjs(overtimeAccomplishment.encodedTimeIn), 'minute') / 60 + Number.EPSILON) * 100) /
          100;
        computedEncodedHours = Math.round((computedEncodedHours + Number.EPSILON) * 100) / 100;
      }

      if (computedEncodedHours > 4) {
        computedEncodedHours = (this.getComputedDutyHours(computedEncodedHours) * 100) / 100;
      }
      return computedEncodedHours;
    } catch (error) {
      console.log(error);
      return null;
    }
  }

  async getOvertimeDetails(employeeId: string, overtimeApplicationId: string) {
    try {
      const employeeSchedules = await this.employeeScheduleService.getAllEmployeeSchedules(employeeId);

      const scheduleBase = employeeSchedules !== null ? employeeSchedules[0].scheduleBase : null;
      const restDays = employeeSchedules !== null ? employeeSchedules[0].restDays : null;
      const employeeDetails = await this.employeeService.getBasicEmployeeDetailsByEmployeeId(employeeId);

      const overtimeDetails = (await this.overtimeAccomplishmentService.crud().findOne({
        find: {
          where: {
            overtimeEmployeeId: {
              employeeId,
              overtimeApplicationId: {
                id: overtimeApplicationId,
              },
            },
          },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
        },
      })) as OvertimeAccomplishment;

      //const supervisorId = (await this.employeeService.getEmployeeSupervisorId(employeeId)).toString();
      //const supervisorDetails = await this.employeeService.getBasicEmployeeDetailsByEmployeeId(supervisorId);

      //const supervisorEmployeeSignatures = await this.employeeService.getEmployeeAndSupervisorName(employeeId, supervisorId);

      //const supervisorEmployeeSignatures = { employeeName: employeeDetails.employeeFullName, supervisorName: supervisorDetails.employeeFullName, employeeSignature: employeeDetails.signatureUrl, supervisorSignature: supervisorDetails.signatureUrl }

      const { createdAt, updatedAt, deletedAt, ...rest } = overtimeDetails;

      const { id, ...restOfOvertimeApplication } = overtimeDetails.overtimeEmployeeId.overtimeApplicationId;

      let didFaceScan = null;
      let dtr = null;

      dtr = await this.dailyTimeRecordService.getDtrByCompanyIdAndDay({
        companyId: employeeDetails.companyId,
        date: dayjs(overtimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate).toDate(),
      });

      if (scheduleBase === ScheduleBase.OFFICE) {
        didFaceScan = await this.dailyTimeRecordService.getHasIvms({
          companyId: employeeDetails.companyId.replace('-', ''),
          entryDate: rest.overtimeEmployeeId.overtimeApplicationId.plannedDate,
        });
        if (didFaceScan) {
          dtr = await this.dailyTimeRecordService.getDtrByCompanyIdAndDay({
            companyId: employeeDetails.companyId,
            date: dayjs(overtimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate).toDate(),
          });
        }
      }

      const updatedOvertimeDetails = (await this.overtimeAccomplishmentService.crud().findOne({
        find: {
          select: {
            id: true,
            encodedTimeIn: true,
            encodedTimeOut: true,
            accomplishments: true,
            actualHrs: true,
            approvedBy: true,
            status: true,
            remarks: true,
            overtimeEmployeeId: { id: true, overtimeApplicationId: { estimatedHours: true, plannedDate: true } },
          },
          where: { overtimeEmployeeId: { employeeId, overtimeApplicationId: { id: overtimeApplicationId } } },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
        },
      })) as OvertimeAccomplishment;
      const { overtimeEmployeeId, approvedBy, ...restOfUpdatedOvertime } = updatedOvertimeDetails;
      const estimatedHours = overtimeEmployeeId.overtimeApplicationId.estimatedHours;
      const _approvedBy =
        approvedBy === null || approvedBy === ''
          ? null
          : (await this.employeeService.getBasicEmployeeDetailsByEmployeeId(approvedBy)).employeeFullName;
      const entries = await this.dailyTimeRecordService.getEntriesTheDayAndTheNext({
        companyId: employeeDetails.companyId,
        date: restOfOvertimeApplication.plannedDate,
      });

      let computedEncodedHours = null;
      const plannedDate = updatedOvertimeDetails.overtimeEmployeeId.overtimeApplicationId.plannedDate;
      // hours are computed from the suspension start on a work suspension day; the response keeps the encoded start
      const encodedTimeInForHours = await this.getSuspensionAdjustedOvertimeStart(
        employeeId,
        plannedDate,
        updatedOvertimeDetails.encodedTimeIn,
        updatedOvertimeDetails.encodedTimeOut
      );

      if (updatedOvertimeDetails.encodedTimeIn !== null && updatedOvertimeDetails.encodedTimeOut !== null) {
        if (dayjs(plannedDate).day() in restDays) {
          computedEncodedHours =
            ((dayjs(updatedOvertimeDetails.encodedTimeOut).diff(dayjs(encodedTimeInForHours), 'minute') / 60 + Number.EPSILON) * 100) / 100;
          computedEncodedHours = Math.round((computedEncodedHours + Number.EPSILON) * 100) / 100;
        } else {
          //get overtime after schedule
          computedEncodedHours =
            ((dayjs(updatedOvertimeDetails.encodedTimeOut).diff(dayjs(encodedTimeInForHours), 'minute') / 60 + Number.EPSILON) * 100) / 100;

          computedEncodedHours = Math.round((computedEncodedHours + Number.EPSILON) * 100) / 100;
        }
        //1. get previous day schedule
        const previousDaySchedule = await this.employeeScheduleService.getEmployeeScheduleByDtrDate(
          employeeId,
          dayjs(plannedDate).subtract(1, 'day').toDate()
        );
        //if nightshift
        if (previousDaySchedule.schedule.shift === ScheduleShift.NIGHT) {
          //check previous day time out
          const previousDayTimeOutDate = dayjs(plannedDate + ' ' + previousDaySchedule.schedule.timeOut).add(1, 'day');

          const encodedTimeInDate = dayjs(encodedTimeInForHours);

          const otAndPreviousShiftInterval = encodedTimeInDate.diff(previousDayTimeOutDate, 'minute');

          if (employeeDetails.userRole !== 'job_order') {
            if (computedEncodedHours > 4) {
              if (otAndPreviousShiftInterval < 60) {
                //straight duty
                computedEncodedHours = this.getComputedStraightDutyHours(computedEncodedHours);
              } else {
                //not straight duty
                computedEncodedHours = this.getComputedHours(computedEncodedHours);
              }
              console.log('nightshift: ' + computedEncodedHours);
            }
            //console.log(computedEncodedHours);
          } else computedEncodedHours = computedEncodedHours >= 5 ? computedEncodedHours - 1 : computedEncodedHours; // minus 1 to account lunchbreak
        } else {
          const currentDaySchedule = await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, dayjs(plannedDate).toDate());
          const encodedTimeInDate = dayjs(encodedTimeInForHours);
          const otAndPreviousShiftInterval = encodedTimeInDate.diff(plannedDate + ' ' + currentDaySchedule.schedule.timeOut, 'minute');

          if (computedEncodedHours > 4) {
            if (employeeDetails.userRole !== 'job_order') {
              console.log('currentDaySchedule.schedule.timeOut: ' + currentDaySchedule.schedule.timeOut);
              console.log('encodedTimeInDate: ' + encodedTimeInDate);
              console.log('otAndPreviousShiftInterval: ' + otAndPreviousShiftInterval);
              if (otAndPreviousShiftInterval < 60 && otAndPreviousShiftInterval >= 0) {
                //   computedEncodedHours = this.getComputedStraightDutyHours(computedEncodedHours);
                computedEncodedHours = this.getComputedAterDutyHours(computedEncodedHours);
                console.log('1: ' + computedEncodedHours);
              } else {
                //   computedEncodedHours = this.getComputedHours(computedEncodedHours);
                computedEncodedHours = this.getComputedDutyHours(computedEncodedHours);

                console.log('2: ' + computedEncodedHours);
              }
            } else computedEncodedHours = computedEncodedHours >= 5 ? computedEncodedHours - 1 : computedEncodedHours; // minus 1 to account lunchbreak
          }
        }
      }

      return {
        ...restOfUpdatedOvertime,
        entriesForTheDay: entries,
        plannedDate,
        approvedBy: _approvedBy,
        didFaceScan,
        estimatedHours: estimatedHours === null ? null : estimatedHours,
        computedEncodedHours: computedEncodedHours > 0 ? computedEncodedHours : 0,
      };
    } catch (error) {
      throw new NotFoundException(error.message);
    }
  }

  async updateOvertimeAccomplishment(updateOvertimeAccomplishmentDto: UpdateOvertimeAccomplishmentDto) {
    const { employeeId, overtimeApplicationId, ...overtimeAccomplishmentDto } = updateOvertimeAccomplishmentDto;

    const _overtimeApplicationId = overtimeApplicationId.id ? overtimeApplicationId.id : overtimeApplicationId;

    // encoded time logs must be on the planned date (a wrong date moves the hours out of that day)
    const { encodedTimeIn, encodedTimeOut } = overtimeAccomplishmentDto as { encodedTimeIn?: string | Date; encodedTimeOut?: string | Date };
    if (encodedTimeIn || encodedTimeOut) {
      const planned = (
        await this.overtimeAccomplishmentService.rawQuery(
          `SELECT DATE_FORMAT(planned_date,'%Y-%m-%d') plannedDate FROM overtime_application WHERE overtime_application_id = ?;`,
          [_overtimeApplicationId]
        )
      )[0] as { plannedDate: string } | undefined;
      if (planned) {
        const error = validateOvertimeLogWindow(planned.plannedDate, encodedTimeIn, encodedTimeOut);
        if (error) throw new HttpException(error, HttpStatus.BAD_REQUEST);
      }
    }

    const id = (
      await this.overtimeAccomplishmentService.rawQuery(
        `
    SELECT oa.overtime_accomplishment id FROM overtime_accomplishment oa INNER JOIN overtime_employee oe ON oa.overtime_employee_id_fk = oe.overtime_employee_id WHERE employee_id_fk=? AND overtime_application_id_fk = ?;`,
        [employeeId, _overtimeApplicationId]
      )
    )[0];

    const result = await this.overtimeAccomplishmentService.crud().update({
      dto: {
        ...overtimeAccomplishmentDto,
        approvedBy:
          typeof overtimeAccomplishmentDto.approvedBy === 'undefined' || overtimeAccomplishmentDto.approvedBy === null
            ? null
            : overtimeAccomplishmentDto.approvedBy,
        dateApproved: dayjs().toDate(),
      },
      updateBy: {
        id: id.id,
      },
    });

    if (result.affected > 0) return updateOvertimeAccomplishmentDto;
  }

  async updateAllOvertimeAccomplishment(updateAllOvertimeAccomplishmentDto: UpdateAllOvertimeAccomplishmentDto) {
    const { employeeIds, overtimeApplicationId, ...restOfOvertimeAccomplishmentDto } = updateAllOvertimeAccomplishmentDto;
    const updatedOvertimeAccomplishments = await Promise.all(
      employeeIds.map(async (employeeId) => {
        const id = (
          await this.overtimeAccomplishmentService.rawQuery(
            `
              SELECT oa.overtime_accomplishment id 
                FROM overtime_accomplishment oa 
              INNER JOIN overtime_employee oe ON oa.overtime_employee_id_fk = oe.overtime_employee_id 
              WHERE employee_id_fk=? AND overtime_application_id_fk = ?;`,
            [employeeId, overtimeApplicationId]
          )
        )[0];
        const result = await this.overtimeAccomplishmentService.crud().update({
          dto: { ...restOfOvertimeAccomplishmentDto, dateApproved: dayjs().toDate() },
          updateBy: {
            id: id.id,
          },
        });
        if (result.affected > 0) return { employeeId, ...restOfOvertimeAccomplishmentDto };
      })
    );
    return updatedOvertimeAccomplishments;
  }

  async getEmployeeListBySupervisorId(employeeId: string) {
    const employeeDetails = await this.employeeService.getEmployeeDetails(employeeId);
    const orgId = employeeDetails.assignment.id;
    const employeeSupervisor = await this.overtimeImmediateSupervisorService.crud().findOneOrNull({
      find: { select: { orgId: true }, where: { employeeId } },
    });

    if (
      employeeSupervisor !== null ||
      employeeDetails.userRole === 'department_manager' ||
      employeeDetails.userRole === 'oic_department_manager' ||
      employeeDetails.userRole === 'division_manager' ||
      employeeDetails.userRole === 'oic_division_manager' ||
      employeeDetails.userRole === 'assistant_general_manager' ||
      employeeDetails.userRole === 'oic_assistant_general_manager' ||
      employeeDetails.userRole === 'oic_general_manager' ||
      employeeDetails.userRole === 'general_manager'
    ) {
      // management level employees cannot have overtime → leave them out of the picker
      const employees = await this.employeeService.getEmployeesByOrgId(orgId);
      // OICs without RATA can have overtime: add the ones of this org whose plantilla position is elsewhere
      const listed = new Set(employees.map((e) => e.value));
      for (const oic of await this.getOicsWithoutRataOfOrg(orgId)) if (!listed.has(oic.value)) employees.push(oic);
      employees.sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''));
      const management = new Set((await this.getManagementLevelEmployees(employees.map((e) => e.value))).map((m) => m.employeeId));
      // separated employees (retired, resigned, deceased, ...) cannot be given overtime either
      const separated = await this.getSeparatedEmployeeIds(employees.map((e) => e.value));
      return employees.filter((e) => !management.has(e.value) && !separated.has(e.value));
    } else throw new HttpException('You are not an immediate supervisor or a manager.', HttpStatus.FORBIDDEN);
  }

  /** months an overtime immediate supervisor keeps the Overtime page (reports only) after being removed / reassigned */
  static readonly OT_SUPERVISOR_REPORT_MONTHS = 2;

  /** HRMS temporary reassignment of the employee that is active today (date from), or null */
  private async getActiveTemporaryReassignmentDate(employeeId: string): Promise<string | null> {
    const hrms = process.env.HRMS_DB_NAME;
    const rows = (await this.overtimeApplicationService.rawQuery(
      `SELECT DATE_FORMAT(t.date_from, '%Y-%m-%d') dateFrom
         FROM ${hrms}employee_temporary_assignment t
        WHERE t.employee_id_fk = ? AND t.status = 'active' AND t.deleted_at IS NULL
          AND t.date_from <= CURDATE() AND (t.date_to IS NULL OR t.date_to >= CURDATE())
        ORDER BY t.date_from DESC LIMIT 1`,
      [employeeId]
    )) as { dateFrom: string }[];
    return rows[0]?.dateFrom ?? null;
  }

  /**
   * Overtime immediate supervisor status of an employee:
   * - can apply: listed in Overtime Immediate Supervisors and not temporarily reassigned;
   * - removed from the list or temporarily reassigned: cannot apply, but keeps the Overtime page for 2 months
   *   (reports for Finance / OT pay), counted from the removal or the reassignment start.
   */
  async getOvertimeImmediateSupervisorStatus(employeeId: string) {
    const rows = (await this.overtimeImmediateSupervisorService
      .crud()
      .getRepository()
      .find({ where: { employeeId }, withDeleted: true, order: { createdAt: 'DESC' } })) as OvertimeImmediateSupervisor[];
    if (rows.length === 0) return null;
    const row = rows.find((r) => !r.deletedAt) ?? rows[0];

    const reassignedFrom = row.deletedAt ? null : await this.getActiveTemporaryReassignmentDate(employeeId);
    const removedAt = row.deletedAt ? dayjs(row.deletedAt) : reassignedFrom ? dayjs(reassignedFrom) : null;
    const reportsUntil = removedAt ? removedAt.add(OvertimeService.OT_SUPERVISOR_REPORT_MONTHS, 'month') : null;

    return {
      overtimeImmediateSupervisorId: row.id,
      canApply: removedAt === null,
      reason: row.deletedAt ? 'removed' : reassignedFrom ? 'reassigned' : null,
      removedAt: removedAt ? removedAt.format('YYYY-MM-DD') : null,
      reportsUntil: reportsUntil ? reportsUntil.format('YYYY-MM-DD') : null,
      hasAccess: reportsUntil === null || !dayjs().startOf('day').isAfter(reportsUntil),
    };
  }

  /** login (portal): the id while the employee can apply or is within the 2-month report window */
  async getOvertimeImmediateSupervisorByEmployeeId(employeeId: string) {
    try {
      const status = await this.getOvertimeImmediateSupervisorStatus(employeeId);
      return status && status.hasAccess ? status.overtimeImmediateSupervisorId : null;
    } catch (error) {
      return null;
    }
  }

  /** removed or temporarily reassigned overtime immediate supervisors cannot file overtime */
  private async assertCanApplyAsImmediateSupervisor(overtimeImmediateSupervisorId: string | null) {
    if (!overtimeImmediateSupervisorId) return;
    const row = (await this.overtimeImmediateSupervisorService
      .crud()
      .getRepository()
      .findOne({ where: { id: overtimeImmediateSupervisorId }, withDeleted: true })) as OvertimeImmediateSupervisor;
    if (!row || row.deletedAt)
      throw new HttpException('You were removed from the Overtime Immediate Supervisors and can no longer apply for overtime.', HttpStatus.BAD_REQUEST);
    if (await this.getActiveTemporaryReassignmentDate(row.employeeId))
      throw new HttpException('Temporarily reassigned personnel cannot apply for overtime.', HttpStatus.BAD_REQUEST);
  }

  async approveOvertime(updateOvertimeApprovalDto: UpdateOvertimeApprovalDto) {
    const { overtimeApplicationId, status, ...restOfOvertimeApprovalDto } = updateOvertimeApprovalDto;
    const overtimeApplication = await this.overtimeApplicationService.crud().update({
      dto: { status },
      updateBy: { id: overtimeApplicationId },
    });

    if (overtimeApplication.affected > 0) {
      const overtimeApproval = await this.overtimeApprovalService.crud().update({
        dto: { ...restOfOvertimeApprovalDto, dateApproved: dayjs().toDate() },
        updateBy: { overtimeApplicationId: { id: overtimeApplicationId } },
      });
      if (overtimeApproval.affected > 0) return updateOvertimeApprovalDto;
    }
    return {};
  }

  /**
   * Employee's accomplishment form (PATCH /overtime/employees/accomplishments): saves the accomplishments and the
   * encoded time in / out. Only these fields are saved, so extra form fields (e.g. encodedTimeInTime) are ignored.
   */
  async updateAccomplishments(updateOvertimeAccomplishmentByEmployeeDto: UpdateOvertimeAccomplishmentByEmployeeDto) {
    const { employeeId, overtimeApplicationId, accomplishments, encodedTimeIn, encodedTimeOut } = updateOvertimeAccomplishmentByEmployeeDto;

    const overtimeEmployee = await this.overtimeEmployeeService.crud().findOneOrNull({
      find: { select: { id: true }, where: { overtimeApplicationId: { id: overtimeApplicationId }, employeeId } },
    });
    if (!overtimeEmployee) throw new HttpException('You are not included in this overtime.', HttpStatus.NOT_FOUND);

    const toDate = (value: unknown) => {
      if (value === undefined) return undefined;
      if (value === null || value === '') return null;
      if (typeof value !== 'string' && !(value instanceof Date)) throw new HttpException('Invalid overtime time log.', HttpStatus.BAD_REQUEST);
      const date = dayjs(value);
      if (!date.isValid()) throw new HttpException('Invalid overtime time log.', HttpStatus.BAD_REQUEST);
      return date.toDate();
    };
    const timeIn = toDate(encodedTimeIn);
    const timeOut = toDate(encodedTimeOut);

    // encoded time logs must be on the planned date (a wrong date moves the hours out of that day)
    if (timeIn || timeOut) {
      const planned = (
        await this.overtimeAccomplishmentService.rawQuery(
          `SELECT DATE_FORMAT(planned_date,'%Y-%m-%d') plannedDate FROM overtime_application WHERE overtime_application_id = ?;`,
          [overtimeApplicationId]
        )
      )[0] as { plannedDate: string } | undefined;
      if (planned) {
        const error = validateOvertimeLogWindow(planned.plannedDate, timeIn, timeOut);
        if (error) throw new HttpException(error, HttpStatus.BAD_REQUEST);
      }
    }

    const dto: Partial<OvertimeAccomplishment> = { accomplishments };
    if (timeIn !== undefined) dto.encodedTimeIn = timeIn;
    if (timeOut !== undefined) dto.encodedTimeOut = timeOut;

    const result = await this.overtimeAccomplishmentService.crud().update({
      dto,
      updateBy: { overtimeEmployeeId: { id: overtimeEmployee.id } },
    });
    if (result.affected > 0) return updateOvertimeAccomplishmentByEmployeeDto;
  }

  private async getOvertimesByEmployeeIdAndStatus(employeeId: string, status: OvertimeStatus) {
    try {
      const overtimes = (await this.overtimeEmployeeService.crud().findAll({
        find: {
          select: {
            overtimeApplicationId: {
              id: true,
              estimatedHours: true,
              managerId: true,
              plannedDate: true,
              purpose: true,
              status: true,
              overtimeImmediateSupervisorId: { employeeId: true },
            },
          },
          order: { overtimeApplicationId: { plannedDate: 'DESC' } },
          where: { employeeId, overtimeApplicationId: { status } },
          relations: { overtimeApplicationId: true },
        },
      })) as OvertimeEmployee[];

      const result = await Promise.all(
        overtimes.map(async (overtimeEmployee) => {
          const {
            overtimeApplicationId: { createdAt, deletedAt, updatedAt, ...restOfOvertimes },
          } = overtimeEmployee;
          return restOfOvertimes;
        })
      );
      return result;
    } catch (error) {
      console.log(error);
    }
  }

  async getOvertimesByEmployeeId(employeeId: string) {
    const pending = await this.getOvertimesByEmployeeIdAndStatus(employeeId, OvertimeStatus.PENDING);
    const disapproved = await this.getOvertimesByEmployeeIdAndStatus(employeeId, OvertimeStatus.DISAPPROVED);
    const approved = await this.getOvertimesByEmployeeIdAndStatus(employeeId, OvertimeStatus.APPROVED);

    return {
      completed: { approved, disapproved },
      forApproval: pending,
    };
  }

  async getOvertimeAccomplishmentByEmployeeIdByYearMonth(employeeId: string, yearMonth: string) {
    const [year, month] = yearMonth.split('-').map(Number);
    const lastDay = dayjs(yearMonth + '-01').daysInMonth();
    const start = new Date(year, month - 1, 1);
    const end = new Date(year, month - 1, lastDay);
    const pendingsStart = dayjs().subtract(6, 'month').toDate();
    const pendingEnd = dayjs().toDate();

    try {
      const supervisorId = await this.employeeService.getEmployeeSupervisorId(employeeId);

      const supervisorName = (await this.employeeService.getBasicEmployeeDetailsByEmployeeId(supervisorId)).employeeFullName;

      const pendingOvertimes = (await this.overtimeAccomplishmentService.crud().findAll({
        find: {
          select: {
            overtimeEmployeeId: {
              id: true,
              employeeId: true,
              overtimeApplicationId: { id: true, status: true, purpose: true, plannedDate: true, estimatedHours: true },
            },
            remarks: true,
            status: true,
            approvedBy: true,
            dateApproved: true,
            accomplishments: true,
            encodedTimeIn: true,
            ivmsTimeIn: true,
            ivmsTimeOut: true,
            encodedTimeOut: true,
            actualHrs: true,
            id: true,
          },
          where: {
            overtimeEmployeeId: {
              employeeId,
              overtimeApplicationId: { status: OvertimeStatus.APPROVED, plannedDate: Between(pendingsStart, pendingEnd) },
            },
            status: OvertimeStatus.PENDING,
          },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
          order: { overtimeEmployeeId: { overtimeApplicationId: { plannedDate: 'DESC' } } },
          loadRelationIds: true,
          loadEagerRelations: true,
          relationLoadStrategy: 'query',
        },
        onError: () => new NotFoundException(),
      })) as OvertimeAccomplishment[];

      const pendingResult = await Promise.all(
        pendingOvertimes.map(async (overtime) => {
          const { overtimeEmployeeId, remarks, status } = overtime;

          const { overtimeApplicationId, employeeId } = overtimeEmployeeId;
          const { estimatedHours, plannedDate, purpose } = overtimeApplicationId;

          const dateOfOTApproval = dayjs(
            (await this.overtimeApprovalService.crud().findAll({ find: { select: { dateApproved: true }, where: { overtimeApplicationId } } }))[0]
              .dateApproved
          ).format('YYYY-MM-DD');

          const { otSupervisorName } = (
            await this.overtimeAccomplishmentService.rawQuery(
              `
            (SELECT ${process.env.HRMS_DB_NAME}get_employee_fullname2(ois.employee_id_fk) otSupervisorName 
                        FROM overtime_application oa 
                          INNER JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id  = oa.overtime_immediate_supervisor_id_fk
            WHERE oa.overtime_application_id=?
            )
            UNION 
            (
            SELECT ${process.env.HRMS_DB_NAME}get_employee_fullname2(oa.manager_id_fk) otSupervisorName 
                        FROM overtime_application oa WHERE oa.overtime_application_id=?
            );
          `,
              [overtimeApplicationId.id, overtimeApplicationId.id]
            )
          )[0];

          const overtimeAccomplishmentDetails = await this.getOvertimeDetails(employeeId, overtimeApplicationId.id);

          return {
            supervisorName,
            otSupervisorName,
            ...overtimeAccomplishmentDetails,
            overtimeApplicationId: overtimeApplicationId.id,
            estimatedHours,
            dateOfOTApproval,
            plannedDate,
            employeeId,
            purpose,
            remarks,
            status,
          };
        })
      );

      const approvedOvertimes = (await this.overtimeAccomplishmentService.crud().findAll({
        find: {
          select: {
            overtimeEmployeeId: {
              id: true,
              employeeId: true,
              overtimeApplicationId: { id: true, status: true, purpose: true, plannedDate: true, estimatedHours: true },
            },
            remarks: true,
            status: true,
            actualHrs: true,
            ivmsTimeIn: true,
            ivmsTimeOut: true,
            accomplishments: true,
            id: true,
          },
          where: {
            overtimeEmployeeId: { employeeId, overtimeApplicationId: { status: OvertimeStatus.APPROVED, plannedDate: Between(start, end) } },
            status: OvertimeStatus.APPROVED,
          },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
          order: { overtimeEmployeeId: { overtimeApplicationId: { plannedDate: 'DESC' } } },
          loadRelationIds: true,
          loadEagerRelations: true,
          relationLoadStrategy: 'query',
        },
        onError: () => new NotFoundException(),
      })) as OvertimeAccomplishment[];

      const approvedResult = await Promise.all(
        approvedOvertimes.map(async (overtime) => {
          const { overtimeEmployeeId, remarks, status } = overtime;

          const { overtimeApplicationId, employeeId } = overtimeEmployeeId;
          const { estimatedHours, plannedDate, purpose } = overtimeApplicationId;

          const overtimeAccomplishmentDetails = await this.getOvertimeDetails(employeeId, overtimeApplicationId.id);

          const dateOfOTApproval = dayjs(
            (await this.overtimeApprovalService.crud().findAll({ find: { select: { dateApproved: true }, where: { overtimeApplicationId } } }))[0]
              .dateApproved
          ).format('YYYY-MM-DD');

          const { otSupervisorName } = (
            await this.overtimeAccomplishmentService.rawQuery(
              `
            (SELECT ${process.env.HRMS_DB_NAME}get_employee_fullname2(ois.employee_id_fk) otSupervisorName 
                        FROM overtime_application oa 
                          INNER JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id  = oa.overtime_immediate_supervisor_id_fk
            WHERE oa.overtime_application_id=?
            )
            UNION 
            (
            SELECT ${process.env.HRMS_DB_NAME}get_employee_fullname2(oa.manager_id_fk) otSupervisorName 
                        FROM overtime_application oa WHERE oa.overtime_application_id=?
            );
          `,
              [overtimeApplicationId.id, overtimeApplicationId.id]
            )
          )[0];

          return {
            ...overtimeAccomplishmentDetails,
            otSupervisorName,
            overtimeApplicationId: overtimeApplicationId.id,
            estimatedHours,
            plannedDate,
            dateOfOTApproval,
            employeeId,
            purpose,
            remarks,
            status,
          };
        })
      );

      return { forApproval: pendingResult, completed: approvedResult };
    } catch (error) {
      throw new HttpException(error, httpStatusOf(error));
    }
  }

  async getOvertimeAccomplishmentByEmployeeId(employeeId: string) {
    //!TODO refactor this
    try {
      const supervisorId = await this.employeeService.getEmployeeSupervisorId(employeeId);

      const supervisorName = (await this.employeeService.getBasicEmployeeDetailsByEmployeeId(supervisorId)).employeeFullName;

      const pendingOvertimes = (await this.overtimeAccomplishmentService.crud().findAll({
        find: {
          select: {
            overtimeEmployeeId: {
              id: true,
              employeeId: true,
              overtimeApplicationId: { id: true, status: true, purpose: true, plannedDate: true, estimatedHours: true },
            },
            remarks: true,
            status: true,
            approvedBy: true,
            dateApproved: true,
            accomplishments: true,
            encodedTimeIn: true,
            ivmsTimeIn: true,
            ivmsTimeOut: true,
            encodedTimeOut: true,
            actualHrs: true,
            id: true,
          },
          where: {
            overtimeEmployeeId: { employeeId, overtimeApplicationId: { status: OvertimeStatus.APPROVED } },
            status: OvertimeStatus.PENDING,
          },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
          order: { overtimeEmployeeId: { overtimeApplicationId: { plannedDate: 'DESC' } } },
          loadRelationIds: true,
          loadEagerRelations: true,
          relationLoadStrategy: 'query',
        },
        onError: () => new NotFoundException(),
      })) as OvertimeAccomplishment[];

      const pendingResult = await Promise.all(
        pendingOvertimes.map(async (overtime) => {
          const { overtimeEmployeeId, remarks, status } = overtime;

          const { overtimeApplicationId, employeeId } = overtimeEmployeeId;
          const { estimatedHours, plannedDate, purpose } = overtimeApplicationId;

          const dateOfOTApproval = dayjs(
            (await this.overtimeApprovalService.crud().findAll({ find: { select: { dateApproved: true }, where: { overtimeApplicationId } } }))[0]
              .dateApproved
          ).format('YYYY-MM-DD');

          const overtimeAccomplishmentDetails = await this.getOvertimeDetails(employeeId, overtimeApplicationId.id);

          return {
            supervisorName,
            ...overtimeAccomplishmentDetails,
            overtimeApplicationId: overtimeApplicationId.id,
            estimatedHours,
            dateOfOTApproval,
            plannedDate,
            employeeId,
            purpose,
            remarks,
            status,
          };
        })
      );

      const approvedOvertimes = (await this.overtimeAccomplishmentService.crud().findAll({
        find: {
          select: {
            overtimeEmployeeId: {
              id: true,
              employeeId: true,
              overtimeApplicationId: { id: true, status: true, purpose: true, plannedDate: true, estimatedHours: true },
            },
            remarks: true,
            status: true,
            actualHrs: true,
            ivmsTimeIn: true,
            ivmsTimeOut: true,
            accomplishments: true,
            id: true,
          },
          where: {
            overtimeEmployeeId: { employeeId, overtimeApplicationId: { status: OvertimeStatus.APPROVED } },
            status: OvertimeStatus.APPROVED,
          },
          relations: { overtimeEmployeeId: { overtimeApplicationId: true } },
          order: { overtimeEmployeeId: { overtimeApplicationId: { plannedDate: 'DESC' } } },
          loadRelationIds: true,
          loadEagerRelations: true,
          relationLoadStrategy: 'query',
        },
        onError: () => new NotFoundException(),
      })) as OvertimeAccomplishment[];

      const approvedResult = await Promise.all(
        approvedOvertimes.map(async (overtime) => {
          const { overtimeEmployeeId, remarks, status } = overtime;

          const { overtimeApplicationId, employeeId } = overtimeEmployeeId;
          const { estimatedHours, plannedDate, purpose } = overtimeApplicationId;

          const overtimeAccomplishmentDetails = await this.getOvertimeDetails(employeeId, overtimeApplicationId.id);

          const dateOfOTApproval = dayjs(
            (await this.overtimeApprovalService.crud().findAll({ find: { select: { dateApproved: true }, where: { overtimeApplicationId } } }))[0]
              .dateApproved
          ).format('YYYY-MM-DD');

          return {
            ...overtimeAccomplishmentDetails,
            overtimeApplicationId: overtimeApplicationId.id,
            estimatedHours,
            plannedDate,
            dateOfOTApproval,
            employeeId,
            purpose,
            remarks,
            status,
          };
        })
      );

      return { forApproval: pendingResult, completed: approvedResult };
    } catch (error) {
      throw new HttpException(error, httpStatusOf(error));
    }
  }

  async deleteImmediateSupervisor(id: string) {
    // the same employee may have been assigned more than once: remove every active assignment of the employee
    const assignment = (await this.overtimeImmediateSupervisorService
      .crud()
      .getRepository()
      .findOne({ where: { id } })) as OvertimeImmediateSupervisor;
    if (assignment) {
      const result = await this.overtimeImmediateSupervisorService
        .crud()
        .getRepository()
        .softDelete({ employeeId: assignment.employeeId });
      if (result.affected > 0) return { deletedImmediateSupervisor: id };
    }
    // soft delete: the overtimes already filed keep their supervisor, and the removed supervisor keeps the reports for 2 months
    const deleteResult = await this.overtimeImmediateSupervisorService.crud().delete({
      deleteBy: { id },
      softDelete: true,
      onError: (error: { error: { errno: number }; metadata: EntityMetadata }) => {
        if (error.error.errno === 1451) throw new HttpException('Supervisor currently has ongoing overtime application/s', HttpStatus.BAD_REQUEST);
        else throw new InternalServerErrorException();
      },
    });
    if (deleteResult.affected > 0) return { deletedImmediateSupervisor: id };
    throw new InternalServerErrorException();
  }

  //#region Reports
  async getOvertimeAuthorization(overtimeApplicationId: string, immediateSupervisorEmployeeId: string) {
    //

    const overtimeApplication = (
      await this.overtimeApplicationService.rawQuery(
        `
        SELECT DATE_FORMAT(oa.created_at,'%m-%d-%Y') requestedDate, 
        purpose, 
        planned_date plannedDate, 
        estimated_hours estimatedHours, 
        status, 
        DATE_FORMAT(oappr.date_approved,'%m-%d-%Y') managerApprovalDate
        FROM overtime_application oa 
        LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
        INNER JOIN overtime_approval oappr ON oappr.overtime_application_id_fk = oa.overtime_application_id 
        WHERE  oa.overtime_application_id = ? AND (ois.employee_id_fk = ? OR oa.manager_id_fk = ? )
    `,
        [overtimeApplicationId, immediateSupervisorEmployeeId, immediateSupervisorEmployeeId]
      )
    )[0];

    const overtimeEmployees = (await this.overtimeApprovalService.rawQuery(
      `SELECT overtime_employee_id overtimeEmployeeId,employee_id_fk employeeId FROM overtime_employee WHERE overtime_application_id_fk = ?`,
      [overtimeApplicationId]
    )) as {
      overtimeEmployeeId: string;
      employeeId: string;
    }[];

    const employees = await Promise.all(
      overtimeEmployees.map(async (overtimeEmployee) => {
        const employeeDetails = await this.employeeService.getEmployeeDetails(overtimeEmployee.employeeId);
        const { assignment, companyId, employeeFullName, userId } = employeeDetails;
        return {
          overtimeEmployeeId: overtimeEmployee.overtimeEmployeeId,
          companyId,
          employeeId: userId,
          name: employeeFullName,
          assignment: assignment.name,
          position: assignment.positionTitle,
        };
      })
    );

    const managerId = (await this.employeeService.getEmployeeSupervisorId(immediateSupervisorEmployeeId)).toString();
    const supervisorAndManagerNames = await this.employeeService.getEmployeeAndSupervisorName(immediateSupervisorEmployeeId, managerId);

    const supervisorPosition = await (await this.employeeService.getEmployeeDetails(managerId)).assignment.positionTitle;

    return { ...overtimeApplication, employees, signatories: { ...supervisorAndManagerNames, supervisorPosition } };
  }

  async getOvertimeAuthorizationAccomplishmentSummary(
    immediateSupervisorEmployeeId: string,
    year: number,
    month: number,
    half: ReportHalf,
    _natureOfAppointment: string
  ) {
    try {
      const numOfDays = dayjs(year + '-' + month + '-1').daysInMonth();
      const days = half === ReportHalf.FIRST_HALF ? getDayRange1stHalf() : half === ReportHalf.SECOND_HALF ? getDayRange2ndHalf(numOfDays) : [];
      const _month = ('0' + month).slice(-2);
      const periodCovered = dayjs(year + '-' + month + '-1').format('MMMM') + ' ' + days[0] + '-' + days[days.length - 1] + ', ' + year;

      const result = (await this.overtimeApplicationService.rawQuery(
        `
          SELECT DISTINCT 
              emp.company_id companyId,
              oe.employee_id_fk employeeId,
              oappl.overtime_application_id overtimeApplicationId,
              ${process.env.HRMS_DB_NAME}get_employee_fullname2(oe.employee_id_fk) employeeName,
              ${process.env.HRMS_DB_NAME}get_employee_assignment(oe.employee_id_fk) assignment,
              DATE_FORMAT(oappl.planned_date, '%Y-%m-%d') plannedDate,
              DATE_FORMAT(oappl.created_at, '%Y-%m-%d') applicationDate,
              oappl.purpose purpose,
              oacc.accomplishments accomplishments,
              oappl.estimated_hours estimatedHours,
              oacc.actual_hours actualHours,
              oappl.status otStatus,
              oacc.status accomplishmentStatus,
              DATE_FORMAT(oacc.encoded_time_in, '%Y-%m-%d %h:%i %p') timeIn,
              DATE_FORMAT(oacc.encoded_time_out,'%Y-%m-%d %h:%i %p') timeOut
          FROM overtime_application oappl
              INNER JOIN overtime_approval oappr ON oappr.overtime_application_id_fk = oappl.overtime_application_id
              INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oappl.overtime_application_id
              INNER JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id
              INNER JOIN ${process.env.HRMS_DB_NAME}employees emp ON emp._id = oe.employee_id_fk
              LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oappl.overtime_immediate_supervisor_id_fk
          WHERE oappl.status <> 'cancelled' 
              AND (ois.employee_id_fk = ? OR oappl.manager_id_fk = ?)
              AND date_format(planned_date,'%Y')=? 
              AND date_format(planned_date,'%m') = ? 
              AND date_format(planned_date,'%d') IN (?) 
              AND ${natureOfAppointmentOnDate('oe', 'oappl.planned_date')} = ?
          ORDER BY plannedDate ASC, employeeName ASC; 
        `,
        [immediateSupervisorEmployeeId, immediateSupervisorEmployeeId, year, _month, days, _natureOfAppointment]
      )) as {
        companyId: string;
        employeeId: string;
        overtimeApplicationId: string;
        employeeName: string;
        assignment: string;
        plannedDate: Date;
        applicationDate: Date;
        purpose: string;
        accomplishments: string;
        estimatedHours: number;
        actualHours: number;
        otStatus: OvertimeStatus;
        accomplishmentStatus: OvertimeStatus;
        timeIn: string;
        timeOut: string;
      }[];

      const resultWithEncodedHours = await Promise.all(
        result.map(async (accomplishment) => {
          const { employeeId, overtimeApplicationId, ...rest } = accomplishment;
          const overtimeDetails = await this.getOvertimeDetails(employeeId, overtimeApplicationId);
          return { ...rest, encodedHours: overtimeDetails.computedEncodedHours };
        })
      );

      const preparedByDetails = await this.employeeService.getBasicEmployeeDetails(immediateSupervisorEmployeeId);
      const preparedByPosition = preparedByDetails.assignment.positionTitle;
      const orgName = preparedByDetails.assignment.name;

      const notedByEmployeeId = await this.employeeService.getEmployeeSupervisorId(immediateSupervisorEmployeeId);
      const approvedByEmployeeId = await this.employeeService.getEmployeeSupervisorId(notedByEmployeeId.toString());

      const preparedByAndNotedBy = await this.employeeService.getEmployeeAndSupervisorName(
        immediateSupervisorEmployeeId,
        notedByEmployeeId.toString()
      );
      const approvedBy = await this.employeeService.getEmployeeAndSupervisorName(notedByEmployeeId.toString(), approvedByEmployeeId.toString());

      const notedByPosition = (await this.employeeService.getBasicEmployeeDetails(notedByEmployeeId.toString())).assignment.positionTitle;
      const approvedByPosition = (await this.employeeService.getBasicEmployeeDetails(approvedByEmployeeId.toString())).assignment.positionTitle;

      const { employeeName, employeeSignature, supervisorName, supervisorSignature } = preparedByAndNotedBy;

      return {
        periodCovered,
        orgName,
        summary: resultWithEncodedHours,
        signatories: {
          preparedBy: { name: employeeName, signature: employeeSignature, position: preparedByPosition },
          notedBy: { name: supervisorName, signature: supervisorSignature, position: notedByPosition },
          approvedBy: { name: approvedBy.supervisorName, signature: approvedBy.supervisorSignature, position: approvedByPosition },
        },
      };
    } catch (error) {
      throw new NotFoundException('!@#', error.message);
    }
  }

  /**
   * overtime_employee keeps the salary grade amount / daily rate in effect on the planned date, taken from
   * NOSI/NOSA when the overtime is filed. If the NOSI/NOSA (e.g. a job order's new contract) is encoded
   * later, the row was saved with 0 and the report showed a 0 daily rate. Re-read the rate for those rows.
   */
  async fillMissingOvertimeRates(year: number, month: string, days: number[]) {
    const hrms = process.env.HRMS_DB_NAME;
    return await this.overtimeApplicationService.rawQuery(
      `UPDATE overtime_employee oe
         INNER JOIN overtime_application oa ON oa.overtime_application_id = oe.overtime_application_id_fk
          SET oe.daily_rate = NULLIF(${hrms}get_nosi_nosa_daily_rate(oe.employee_id_fk, oa.planned_date), 0),
              oe.salary_grade_amount = NULLIF(${hrms}get_nosi_nosa_salary_grade_amount(oe.employee_id_fk, oa.planned_date), 0)
        WHERE DATE_FORMAT(oa.planned_date,'%Y') = ? AND DATE_FORMAT(oa.planned_date,'%m') = ? AND DATE_FORMAT(oa.planned_date,'%d') IN (?)
          AND COALESCE(oe.daily_rate, 0) = 0 AND COALESCE(oe.salary_grade_amount, 0) = 0
          AND (COALESCE(${hrms}get_nosi_nosa_daily_rate(oe.employee_id_fk, oa.planned_date), 0) > 0
            OR COALESCE(${hrms}get_nosi_nosa_salary_grade_amount(oe.employee_id_fk, oa.planned_date), 0) > 0);`,
      [String(year), month, days.map((d) => ('0' + d).slice(-2))]
    );
  }

  async getOvertimeSummaryRegular(
    immediateSupervisorEmployeeId: string,
    year: number,
    month: number,
    half: ReportHalf,
    _natureOfAppointment: string
  ) {
    const numOfDays = dayjs(year + '-' + month + '-1').daysInMonth();

    const _month = ('0' + month).slice(-2);

    // ADDED: one flag for "paid by salary grade" (permanent/casual) vs "paid by daily rate" (job order)
    const isSalaryGradeBased = _natureOfAppointment === 'permanent' || _natureOfAppointment === 'casual';

    let overallTotalRegularOTAmount = 0;
    let overallTotalRegularOTAmountOld = 0;

    let overallTotalOffOTAmount = 0;
    let overallTotalOffOTAmountOld = 0;

    let overallTotalSuspensionOTAmount = 0;

    let overallNightDifferentialAmount = 0;
    // let overallNightDifferentialAmountOld = 0;

    let overallTotalOTAmount = 0;
    let overallTotalOTAmountOld = 0;

    let overallSubstituteDutyOTAmount = 0;
    // let overallSubstituteDutyOTAmountOld = 0;

    const days = half === ReportHalf.FIRST_HALF ? getDayRange1stHalf() : half === ReportHalf.SECOND_HALF ? getDayRange2ndHalf(numOfDays) : [];

    const periodCovered = dayjs(year + '-' + month + '-1').format('MMMM') + ' ' + days[0] + '-' + days[days.length - 1] + ', ' + year;

    // rows saved before the employee's NOSI/NOSA was encoded have no rate (0/NULL); fill them first
    // 0 and NULL are read as the same 'no rate' (NULLIF below), so a 0 can never split one employee into two rows
    await this.fillMissingOvertimeRates(year, _month, days);

    const employees = (await this.overtimeApplicationService.rawQuery(
      `
      SELECT 
       DISTINCT oe.employee_id_fk employeeId, 
       ${process.env.HRMS_DB_NAME}get_employee_fullname2(oe.employee_id_fk) employeeName,
       ${process.env.HRMS_DB_NAME}get_company_id_by_employee_id(oe.employee_id_fk) companyId,
       ${natureOfAppointmentOnDate('oe', 'oa.planned_date')} natureOfAppointment, NULLIF(oe.salary_grade_amount, 0) salaryGradeAmount, NULLIF(oe.daily_rate, 0) dailyRate FROM overtime_employee oe 
        INNER JOIN overtime_application oa ON oa.overtime_application_id = oe.overtime_application_id_fk 
        LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
        INNER JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id 
      WHERE date_format(planned_date,'%Y')=? AND date_format(planned_date,'%m') = ? AND date_format(planned_date,'%d') IN (?) 
      AND (ois.employee_id_fk = ? OR oa.manager_id_fk = ?) 
      AND oacc.status IN ('approved','pending') 
      AND oa.status <> 'cancelled'
      AND ${natureOfAppointmentOnDate('oe', 'oa.planned_date')} = ?
    ;`,
      // one row per employee and rate: a promoted employee with two salaries in the period gets two rows
      [year, _month, days, immediateSupervisorEmployeeId, immediateSupervisorEmployeeId, _natureOfAppointment]
    )) as {
      employeeId: string;
      salaryGradeAmount: number;
      dailyRate: number;
      employeeName: string;
      natureOfAppointment: string;
      companyId: string;
    }[];

    const employeeDetails = await Promise.all(
      employees.map(async (employee) => {
        let totalRegularOTHoursRendered = 0;
        let totalOffOTHoursRendered = 0;
        let totalSuspensionOTHoursRendered = 0;
        //check if regular employee
        const { natureOfAppointment } = employee;
        if (
          natureOfAppointment !== _natureOfAppointment
          //&& natureOfAppointment !== 'casual'
        )
          return null;

        const hourlyMonthlyRate = {
          hourlyRate: isSalaryGradeBased ? employee.salaryGradeAmount / 22 / 8 : employee.dailyRate / 8, // CHANGED: uses isSalaryGradeBased
          monthlyRate: isSalaryGradeBased ? employee.salaryGradeAmount : employee.dailyRate * 22, // CHANGED: uses isSalaryGradeBased
        };

        const overtimes = await Promise.all(
          days.map(async (_day) => {
            //const empSched = await this.isRegularOvertimeDay(employee.employeeId, year, month, _day);
            //!TODO get every overtime of the employee on specific year and month on specified days in the half chosen

            // CHANGED: treat 0 the same as NULL for the rate that does not apply.
            // Since Oct 2, 2026, job order rows are saved with salary_grade_amount = 0.00 instead of NULL,
            // which made the old "IS NULL" check skip them.
            const filterForEmployeeRate = isSalaryGradeBased
              ? `AND oe.salary_grade_amount = ? AND (oe.daily_rate IS NULL OR oe.daily_rate = 0) `
              : `AND (oe.salary_grade_amount IS NULL OR oe.salary_grade_amount = 0) AND oe.daily_rate = ? `;
            const employeeRate = isSalaryGradeBased ? employee.salaryGradeAmount : employee.dailyRate; // CHANGED: uses isSalaryGradeBased
            try {
              const overtime = (await this.overtimeApplicationService.rawQuery(
                `
              SELECT date_format(planned_date,'%d') \`day\`,
              oa.overtime_application_id overtimeApplicationId
                FROM overtime_application oa 
              INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id 
              INNER JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id 
              LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
              WHERE date_format(planned_date,'%Y')=? AND date_format(planned_date,'%m') = ? AND  date_format(planned_date,'%d') = ? 
              AND oe.employee_id_fk = ? AND oa.status <> 'cancelled' AND oacc.status IN ('approved','pending') AND (ois.employee_id_fk = ? OR oa.manager_id_fk = ?) 
              AND ${natureOfAppointmentOnDate('oe', 'oa.planned_date')} = ?
              ` +
                  filterForEmployeeRate +
                  ` 
              ORDER BY \`day\` ASC; 
              `,
                [year, _month, _day, employee.employeeId, immediateSupervisorEmployeeId, immediateSupervisorEmployeeId, _natureOfAppointment, employeeRate]
              )) as {
                day: number;
                overtimeApplicationId: string;
              }[];

              // ADDED: no overtime on this day — return an empty day instead of throwing into the catch below
              if (!overtime || overtime.length === 0) {
                return {
                  day: Number.parseInt(_day.toString()),
                  hoursRendered: null,
                  isHoliday: null,
                };
              }

              const overtimeDetails = await Promise.all(
                overtime.map(async (overtimeDetail) => {
                  const { overtimeApplicationId } = overtimeDetail;

                  return { day: _day, ...(await this.getOvertimeDetailsForSummary(employee.employeeId, employee.companyId, overtimeApplicationId)) };
                })
              );

              let isHoliday = false;

              const {
                day,
                accomplishments,
                createdAt,
                deletedAt,
                didFaceScan,
                plannedDate,
                remarks,
                status,
                updatedAt,
                id,
                encodedTimeIn,
                encodedTimeOut,
                ivmsTimeIn,
                ivmsTimeOut,
                ...restOfOvertime
              } = overtimeDetails[0];

              const hoursRendered =
                status === 'approved'
                  ? truncate2(await this.getComputedHrs(restOfOvertime))
                  : (await this.getComputedHrs(restOfOvertime)) !== null
                  ? 0
                  : null;

              let suspensionHrs = 0;

              if (await this.isRegularOvertimeDay(employee.employeeId, year, month, day)) {
                // work suspension (new rules): OT inside suspension start -> midnight is paid 1.5x, the rest 1.25x
                const split = await this.getOvertimeSuspensionSplit(
                  employee.employeeId,
                  dayjs(year + '-' + month + '-' + day).toDate(),
                  hoursRendered,
                  encodedTimeIn,
                  encodedTimeOut
                );
                totalRegularOTHoursRendered += split.regularHrs;
                totalSuspensionOTHoursRendered += split.suspensionHrs;
                suspensionHrs = split.suspensionHrs;
              } else {
                isHoliday = true;
                totalOffOTHoursRendered += hoursRendered;
              }

              return typeof overtime !== 'undefined'
                ? { day, hoursRendered, isHoliday, suspensionHrs }
                : {
                    day: Number.parseInt(_day.toString()),
                    hoursRendered: null,
                    isHoliday,
                  };
            } catch {
              return {
                day: Number.parseInt(_day.toString()),
                hoursRendered: null,
                isHoliday: null,
              };
            }
          })
        );
        const { hourlyRate } = hourlyMonthlyRate;

        // Uncomment these 2 lines and comment the following 2 lines after them if CSC reverts back to the old rules
        // const regularMultiplier = natureOfAppointment === 'permanent' || natureOfAppointment === 'casual' ? 1.25 : 1;
        // const offMultiplier = natureOfAppointment === 'permanent' || natureOfAppointment === 'casual' ? 1.5 : 1;

        const regularMultiplier = REGULAR_OT_MULTIPLIER;
        const offMultiplier = 1.5;
        const suspensionMultiplier = SUSPENSION_OT_MULTIPLIER;

        const regularMultiplierOld = 1;
        const offMultiplierOld = 1;

        const regularOTAmount = Math.round((hourlyRate * totalRegularOTHoursRendered * regularMultiplier + Number.EPSILON) * 1000) / 1000;
        const regularOTAmountOld = Math.round((hourlyRate * totalRegularOTHoursRendered * regularMultiplierOld + Number.EPSILON) * 1000) / 1000;

        const offOTAmount = Math.round((hourlyRate * totalOffOTHoursRendered * offMultiplier + Number.EPSILON) * 1000) / 1000;
        const offOTAmountOld = Math.round((hourlyRate * totalOffOTHoursRendered * offMultiplierOld + Number.EPSILON) * 1000) / 1000;

        const suspensionOTAmount = Math.round((hourlyRate * totalSuspensionOTHoursRendered * suspensionMultiplier + Number.EPSILON) * 1000) / 1000;
        const suspensionOTAmountOld = Math.round((hourlyRate * totalSuspensionOTHoursRendered * regularMultiplierOld + Number.EPSILON) * 1000) / 1000;

        totalRegularOTHoursRendered = Math.round(totalRegularOTHoursRendered * 100) / 100;
        totalSuspensionOTHoursRendered = Math.round(totalSuspensionOTHoursRendered * 100) / 100;
        const totalOTHoursRendered = Math.round((totalRegularOTHoursRendered + totalSuspensionOTHoursRendered + totalOffOTHoursRendered) * 100) / 100;

        const substituteDutyOTHours = 0;
        const substituteAmount = 0;
        const nightDifferentialHrs = 0;
        const nightDifferentialAmount = 0;
        const totalOvertimeAmount =
          Math.round((regularOTAmount + suspensionOTAmount + offOTAmount + substituteAmount + nightDifferentialAmount) * 100) / 100;
        const totalOvertimeAmountOld =
          Math.round((regularOTAmountOld + suspensionOTAmountOld + offOTAmountOld + substituteAmount + nightDifferentialAmount) * 100) / 100;

        overallTotalRegularOTAmount += regularOTAmount;
        overallTotalRegularOTAmountOld += regularOTAmountOld;

        overallTotalOffOTAmount += offOTAmount;
        overallTotalOffOTAmountOld += offOTAmountOld;

        overallTotalSuspensionOTAmount += suspensionOTAmount;

        overallSubstituteDutyOTAmount += substituteAmount;
        overallNightDifferentialAmount += nightDifferentialAmount;

        overallTotalOTAmount += totalOvertimeAmount;
        overallTotalOTAmountOld += totalOvertimeAmountOld;

        return {
          employeeFullName: employee.employeeName,
          overtimes,
          monthlyRate: isSalaryGradeBased ? employee.salaryGradeAmount : truncate2(employee.dailyRate * 22).toFixed(2), // CHANGED: uses isSalaryGradeBased
          hourlyRate: isSalaryGradeBased // CHANGED: uses isSalaryGradeBased
            ? truncate2(employee.salaryGradeAmount / 22 / 8).toFixed(2)
            : truncate2(employee.dailyRate / 8).toFixed(2),
          totalOTHoursRendered,
          totalRegularOTHoursRendered,
          totalOffOTHoursRendered,
          regularOTHrs: totalRegularOTHoursRendered,
          suspensionOTHrs: totalSuspensionOTHoursRendered,

          regularOTAmount: regularOTAmount.toFixed(2),
          regularOTAmountOld,
          differenceRegularOTAmountAndOld: regularOTAmount - regularOTAmountOld,

          offOTAmount: offOTAmount.toFixed(2),
          offOTAmountOld,
          differenceOffOTAmountAndOld: offOTAmount - offOTAmountOld,

          suspensionOTAmount: suspensionOTAmount.toFixed(2),

          substituteDutyOTHours,
          substituteAmount,
          nightDifferentialHrs,
          nightDifferentialAmount,

          totalOvertimeAmount: totalOvertimeAmount.toFixed(2),
          totalOvertimeAmountOld,
          differenceTotalOvertimeOld: (Math.round((totalOvertimeAmount - totalOvertimeAmountOld) * 100) / 100).toFixed(2),
        };
      })
    );
    const filteredEmployeeDetails = [];

    await Promise.all(
      employeeDetails.map(async (employeeDetail) => {
        if (employeeDetail !== null) filteredEmployeeDetails.push(employeeDetail);
      })
    );

    const preparedByPosition = (await this.employeeService.getBasicEmployeeDetails(immediateSupervisorEmployeeId)).assignment.positionTitle;

    const notedByEmployeeId = await this.employeeService.getEmployeeSupervisorId(immediateSupervisorEmployeeId);
    const approvedByEmployeeId = await this.employeeService.getEmployeeSupervisorId(notedByEmployeeId.toString());

    const preparedByAndNotedBy = await this.employeeService.getEmployeeAndSupervisorName(immediateSupervisorEmployeeId, notedByEmployeeId.toString());
    const approvedBy = await this.employeeService.getEmployeeAndSupervisorName(notedByEmployeeId.toString(), approvedByEmployeeId.toString());

    const notedByPosition = (await this.employeeService.getBasicEmployeeDetails(notedByEmployeeId.toString())).assignment.positionTitle;
    const approvedByPosition = (await this.employeeService.getBasicEmployeeDetails(approvedByEmployeeId.toString())).assignment.positionTitle;
    const assignedTo = (await this.employeeService.getBasicEmployeeDetails(immediateSupervisorEmployeeId)).assignment.name;

    const { employeeName, employeeSignature, supervisorName, supervisorSignature } = preparedByAndNotedBy;

    return {
      periodCovered,
      assignedTo,
      summary: filteredEmployeeDetails.sort((a, b) =>
        a.employeeFullName < b.employeeFullName ? -1 : a.employeeFullName > b.employeeFullName ? 1 : 0
      ),
      signatories: {
        preparedBy: { name: employeeName, signature: employeeSignature, position: preparedByPosition },
        notedBy: { name: supervisorName, signature: supervisorSignature, position: notedByPosition },
        approvedBy: { name: approvedBy.supervisorName, signature: approvedBy.supervisorSignature, position: approvedByPosition },
      },
      overallTotalRegularOTAmount: (Math.round(overallTotalRegularOTAmount * 100) / 100).toFixed(2),
      overallTotalRegularOTAmountOld,
      overallTotalOffOTAmount: (Math.round(overallTotalOffOTAmount * 100) / 100).toFixed(2),
      overallTotalOffOTAmountOld,
      overallTotalSuspensionOTAmount: (Math.round(overallTotalSuspensionOTAmount * 100) / 100).toFixed(2),
      overallSubstituteDutyOTAmount,
      overallNightDifferentialAmount,
      overallTotalOTAmount: (Math.round(overallTotalOTAmount * 100) / 100).toFixed(2),
      overallTotalOTAmountOld: (Math.round(overallTotalOTAmountOld * 100) / 100).toFixed(2),
      differenceOverallTotalOTAmountAndOld: (Math.round((overallTotalOTAmount - overallTotalOTAmountOld) * 100) / 100).toFixed(2),
    };
  }

  async getIndividualOvertimeAccomplishment(overtimeApplicationId: string, employeeId: string) {
    const employeeDetails = await this.employeeService.getEmployeeDetails(employeeId);
    const assignment = employeeDetails.assignment.name;
    const supervisorId = await this.employeeService.getEmployeeSupervisorId(employeeId);
    const supervisorPosition = (await this.employeeService.getEmployeeDetails(supervisorId.toString())).assignment.positionTitle;
    const { employeeName, employeeSignature, supervisorName, supervisorSignature } = await this.employeeService.getEmployeeAndSupervisorName(
      employeeId,
      supervisorId.toString()
    );
    const overtimeDetails = (
      await this.overtimeAccomplishmentService.rawQuery(
        `
        SELECT DATE_FORMAT(planned_date,'%Y-%m-%d') \`date\`, oacc.accomplishments accomplishments
          FROM overtime_application oapp
        INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oapp.overtime_application_id
        INNER JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id
        WHERE oe.employee_id_fk = ? AND oapp.overtime_application_id = ?
      ;`,
        [employeeId, overtimeApplicationId]
      )
    )[0];

    return { ...overtimeDetails, employeeName, assignment, employeeSignature, supervisorName, supervisorSignature, supervisorPosition };
  }
  //#endregion Reports

  /**
   * OT start used for the hours: on a TIME_OF_DAY work suspension date, a log that starts before the
   * suspension start and ends after it is counted from the suspension start (the earlier hours are
   * regular duty). Rest days, holidays, other days / logs: the encoded start.
   */
  private async getSuspensionAdjustedOvertimeStart(employeeId: string, plannedDate: Date | string, otStart: Date | null, otEnd: Date | null) {
    if (!otStart || !otEnd) return otStart;
    try {
      const date = dayjs(dayjs(plannedDate).format('YYYY-MM-DD')).toDate();
      const suspension = await this.workSuspensionService.getActiveWorkSuspensionByDate(date);
      if (!suspension || suspension.suspensionType !== WorkSuspensionType.TIME_OF_DAY) return otStart;
      const schedule = (await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, date))?.schedule;
      if (!schedule?.timeIn || !schedule?.timeOut) return otStart;
      // rest day / holiday: there is no regular duty before the suspension start, so every OT hour counts
      // (rest day OT is all paid 1.5x and overrides the suspension rules; HR 2026-11-06, Las Marias 2026-10-28)
      const restDays = (schedule.restDaysNumbers ?? '').split(',').map((d: string) => d.trim());
      if (restDays.includes(dayjs(date).day().toString())) return otStart;
      const isHoliday = (
        await this.employeeScheduleService.rawQuery(`SELECT COUNT(*) n FROM holidays WHERE holiday_date = ?;`, [dayjs(date).format('YYYY-MM-DD')])
      )[0] as { n: number | string };
      if (Number(isHoliday?.n) > 0) return otStart;
      const window = await this.workSuspensionService.getSuspensionWindow(date, schedule);
      return clipOvertimeStartToSuspension(otStart, otEnd, date, window.isSuspended ? window.start : null);
    } catch {
      return otStart;
    }
  }

  private async getComputedHrs(hrsRendered: OvertimeHrsRendered) {
    //
    const { computedEncodedHours, actualHrs } = hrsRendered;
    return actualHrs && actualHrs > 0 ? parseFloat(actualHrs.toString()) : computedEncodedHours;
  }

  /**
   * Splits OT hours on a regular day into regular (1.25x) and work suspension (1.5x) hours.
   * WHOLE_DAY: window is 00:00 -> 24:00 of the date. TIME_OF_DAY: suspension start -> 24:00.
   * Only active WHOLE_DAY / TIME_OF_DAY suspensions split; LEGACY rows make the day an off day instead
   * (see isRegularOvertimeDay) so past reports do not change.
   */
  private async getOvertimeSuspensionSplit(
    employeeId: string,
    date: Date,
    hoursRendered: number | null,
    otStart: Date | null,
    otEnd: Date | null
  ): Promise<OvertimeSuspensionSplit> {
    const notSplit = { regularHrs: hoursRendered && hoursRendered > 0 ? hoursRendered : 0, suspensionHrs: 0 };
    try {
      const suspension = await this.workSuspensionService.getActiveWorkSuspensionByDate(date);
      if (!suspension) return notSplit;
      // WHOLE_DAY: the whole calendar day 00:00 -> 24:00 is the suspension window (HR 2026-10-15)
      if (suspension.suspensionType === WorkSuspensionType.WHOLE_DAY) return splitOvertimeBySuspension(hoursRendered, otStart, otEnd, date, 0);
      if (suspension.suspensionType !== WorkSuspensionType.TIME_OF_DAY) return notSplit;
      const employeeSchedule = await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, date);
      const schedule = employeeSchedule?.schedule;
      if (!schedule?.timeIn || !schedule?.timeOut) return notSplit;
      const window = await this.workSuspensionService.getSuspensionWindow(date, schedule);
      return splitOvertimeBySuspension(hoursRendered, otStart, otEnd, date, window.isSuspended ? window.start : null);
    } catch {
      return notSplit;
    }
  }

  private async isRegularOvertimeDay(employeeId: string, year: number, month: number, day: number) {
    let result = false;
    const employeeSchedule = await this.employeeScheduleService.getEmployeeScheduleByDtrDate(
      employeeId,
      dayjs(year + '-' + month + '-' + day).toDate()
    );
    const restDays: string[] = employeeSchedule !== null ? employeeSchedule.schedule.restDaysNumbers.split(', ') : [];
    const isHoliday = (
      await this.employeeScheduleService.rawQuery(
        `SELECT IF(COUNT(holiday_date)>0,true,false) isHoliday FROM holidays WHERE holiday_date = concat(?,'-',?,'-',?);`,
        [year, month, day]
      )
    )[0].isHoliday;

    const { isWorkSuspension } = (
      await this.employeeScheduleService.rawQuery(
        `SELECT IF(COUNT(*)>0, true,false) isWorkSuspension FROM work_suspension WHERE suspension_date =  concat(?,'-',?,'-',?) AND suspension_type = 'LEGACY';`,
        [year, month, day]
      )
    )[0];

    const dayOfWeek = dayjs(year + '-' + month + '-' + day)
      .day()
      .toString();
    if (restDays.includes(dayOfWeek) || isHoliday === '1' || isWorkSuspension === '1') result = false;
    else result = true;
    return result;
  }

  async getNotifsOvertimesByEmployeeId(employeeId: string) {
    const overtimes = (await this.overtimeAccomplishmentService.rawQuery(
      `
        SELECT oa.overtime_application_id overtimeApplicationId,
        DATE_FORMAT(oa.planned_date,'%Y-%m-%d') plannedDate,
        purpose, 
        status,
        oa.estimated_hours estimatedHours  
        FROM overtime_application oa 
          INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id
        WHERE oe.employee_id_fk = ? 
        AND oa.planned_date BETWEEN DATE_SUB(NOW(),INTERVAL 14 DAY) AND DATE_ADD(NOW(), INTERVAL 14 DAY) 
        ORDER BY oa.planned_date ASC;`,
      [employeeId]
    )) as { overtimeApplicationId: string; plannedDate: Date; purpose: string; status: OvertimeStatus; estimatedHours: number }[];

    const overtimesWithEmployees = await Promise.all(
      overtimes.map(async (overtime) => {
        const { overtimeApplicationId, ...rest } = overtime;
        const employeesWithCurrent = (await this.overtimeAccomplishmentService.rawQuery(
          `
        SELECT employee_id_fk employeeId FROM overtime_employee WHERE overtime_application_id_fk = ? AND employee_id_fk <> ?;
      `,
          [overtimeApplicationId, employeeId]
        )) as { employeeId: string }[];

        const employeeDetails = await Promise.all(
          employeesWithCurrent.map(async (employeeWithCurrent) => {
            const details = await this.employeeService.getEmployeeDetails(employeeWithCurrent.employeeId);
            return {
              employeeId: employeeWithCurrent.employeeId,
              employeeFullName: details.employeeFullName,
              avatarUrl: details.photoUrl,
              position: details.assignment.positionTitle,
              assignment: details.assignment.name,
            };
          })
        );
        return { ...rest, employeeDetails };
      })
    );
    return overtimesWithEmployees;
  }

  /**
   * OT immediate supervisor (or the manager who filed it) cancels an overtime application at any stage — also after the
   * next higher head approved it and after accomplishments were approved (HR, 2026-10-13).
   * Cancelled OT drops out of reports (queries filter status <> 'cancelled'); accomplishments are
   * kept for audit. Already processed payroll periods are not recomputed.
   */
  async immediateSupervisorCancelOvertimeApplication(id: string, cancelDto: CancelOvertimeApplicationDto) {
    const { immediateSupervisorEmployeeId, remarks } = cancelDto;

    const rows = (await this.overtimeApplicationService.rawQuery(
      `
        SELECT oa.overtime_application_id id, oa.status status, ois.employee_id_fk immediateSupervisorEmployeeId, oa.manager_id_fk managerId
        FROM overtime_application oa
        LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk
        WHERE oa.overtime_application_id = ?;
      `,
      [id]
    )) as { id: string; status: OvertimeStatus; immediateSupervisorEmployeeId: string | null; managerId?: string | null }[];

    if (rows.length === 0) throw new NotFoundException('Overtime application not found.');
    const overtimeApplication = rows[0];

    // the OT immediate supervisor, or the manager who filed it (manager-filed OT has no immediate supervisor)
    if (
      overtimeApplication.immediateSupervisorEmployeeId !== immediateSupervisorEmployeeId &&
      overtimeApplication.managerId !== immediateSupervisorEmployeeId
    )
      throw new ForbiddenException('Only the immediate supervisor or the manager who filed this overtime can cancel it.');

    if (overtimeApplication.status === OvertimeStatus.CANCELLED) throw new ConflictException('Overtime application is already cancelled.');

    const previousStatus = overtimeApplication.status;
    const cancelledAt = dayjs().toDate();

    await this.dataSource.transaction(async (entityManager: EntityManager) => {
      await entityManager.query(
        `UPDATE overtime_application
           SET status = ?, cancelled_by = ?, cancelled_at = ?, cancel_remarks = ?
         WHERE overtime_application_id = ?;`,
        [OvertimeStatus.CANCELLED, immediateSupervisorEmployeeId, cancelledAt, remarks, id]
      );
      // keep previous behaviour: mark the approval row as actioned
      await entityManager.query(`UPDATE overtime_approval SET date_approved = ? WHERE overtime_application_id_fk = ?;`, [cancelledAt, id]);
    });

    return { cancelledOvertimeApplication: id, previousStatus, cancelledBy: immediateSupervisorEmployeeId, cancelledAt, remarks };
  }

  private async checkEmployeeHasOtOnUpdate(updateOvertimeApplicationDto: UpdateOvertimeApplicationDto) {
    const { employees, plannedDate, id } = updateOvertimeApplicationDto;
    console.log(id);
    let message = '';
    await Promise.all(
      employees.map(async (employee) => {
        const { employeeHasOtForTheDay, employeeName } = (
          (await this.overtimeApplicationService.rawQuery(
            `
                SELECT if(ote.existingEmployeeOtCount > 0, true, false) employeeHasOtForTheDay,ote.employeeName employeeName
                FROM (SELECT count(*) existingEmployeeOtCount, ${process.env.HRMS_DB_NAME}get_employee_fullname2(oe.employee_id_fk) employeeName FROM overtime_application oa
                  INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id 
                  -- an employee removed from an overtime (by the manager / immediate supervisor) can be requested again
                  LEFT JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id
                WHERE 
                  oa.planned_date = ? AND (oa.status='pending' OR oa.status='approved') 
                  AND (oacc.status IS NULL OR oacc.status NOT IN ('removed by manager', 'removed by immediate supervisor')) 
                  AND oe.employee_id_fk = ? AND oa.overtime_application_id <> ? ) ote; 
            `,
            [plannedDate, employee, id]
          )) as { employeeHasOtForTheDay: string; employeeName: string }[]
        )[0];
        if (employeeHasOtForTheDay !== '0') message += `• ${employeeName}\n`;
      })
    );
    console.log(message);
    if (message !== '') throw new ForbiddenException({ message: `These employees already applied overtime for ${plannedDate}:\n\n ` + message });
  }

  async updateOvertimeDetails(updateOvertimeApplicationDto: UpdateOvertimeApplicationDto) {
    const plannedDateError = checkActualYear('Planned date', updateOvertimeApplicationDto.plannedDate);
    if (plannedDateError) throw new HttpException(plannedDateError, HttpStatus.BAD_REQUEST);
    //
    await this.checkNoManagementEmployees(updateOvertimeApplicationDto.employees);
    await this.checkEmployeeHasOtOnUpdate(updateOvertimeApplicationDto);
    const { id, estimatedHours, plannedDate, purpose, employeeId, employees } = updateOvertimeApplicationDto;
    // who may edit: the OT immediate supervisor of the application, or the manager who filed it
    // (an application filed by a manager has no OT immediate supervisor, only manager_id_fk)
    const canEdit = (
      await this.overtimeApplicationService.rawQuery(
        `SELECT COUNT(*) n FROM overtime_application oa
           LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk
          WHERE oa.overtime_application_id = ? AND (ois.employee_id_fk = ? OR oa.manager_id_fk = ?);`,
        [id, employeeId, employeeId]
      )
    )[0] as { n: number | string };
    if (!canEdit || Number(canEdit.n) === 0)
      throw new HttpException('User is not the immediate supervisor or the manager of this overtime application', 403);
    const otDetails = await this.dataSource.transaction(async (entityManager) => {
      const updateOvertimeApplication = await this.overtimeApplicationService.crud().transact(entityManager).update({
        dto: {
          estimatedHours,
          plannedDate,
          purpose,
        },
        updateBy: { id },
      });
      //Check if overtime application is approved
      const overtimeApplication = (await this.overtimeApplicationService
        .crud()
        .transact(entityManager)
        .findOne({ find: { where: { id } } })) as OvertimeApplication;

      if (overtimeApplication.status === OvertimeStatus.APPROVED) throw new HttpException('Overtime Application is already approved.', 403);
      //Delete Overtime Accomplishments
      await entityManager.query(
        `DELETE FROM overtime_accomplishment WHERE overtime_employee_id_fk IN (
          SELECT overtime_employee_id FROM overtime_employee WHERE overtime_application_id_fk = ?
        );`,
        [id]
      );

      //Delete Overtime Employees
      await entityManager.query(`DELETE FROM overtime_employee WHERE overtime_application_id_fk=?;`, [id]);

      //Update Overtime Employees;
      await Promise.all(
        employees.map(async (employeeId: string) => {
          const overtimeEmployeeId = await this.overtimeEmployeeService.createOvertimeEmployees(
            { employeeId, overtimeApplicationId: overtimeApplication },
            entityManager
          );
          await this.overtimeAccomplishmentService.createOvertimeAccomplishment(
            {
              overtimeEmployeeId,
              status: OvertimeStatus.PENDING,
            },
            entityManager
          );
        })
      );
      if (updateOvertimeApplication.affected > 0) return employeeId;
      return;
    });
    return { overtimeApplicationId: id, employeesAffected: otDetails };
  }

  private getComputedStraightDutyHours(hours: number) {
    let deduction = 0;
    if (hours >= 4) deduction = Math.floor(hours / 4);
    // for (let i = 4; i <= hours; i++) {
    //   if (i % 5 === 0) deduction += 1;
    // }

    return hours - deduction;
  }

  private getComputedHours(hours: number) {
    let deduction = 0;
    if (hours >= 4) deduction = Math.floor(hours / 4);
    // for (let i = 4; i <= hours; i++) {
    //   if (i % 5 === 0) deduction += 1;
    // }

    return hours - deduction;
  }

  private getComputedDutyHours(hours: number) {
    if (hours < 4) {
      return hours;
    }

    // Deduct 1 hour lunch break
    let computedHours = hours - 1;

    // For hours beyond 9, deduct 1 hour for every completed 4 hours
    if (hours > 9) {
      const proceedingHours = hours - 9;
      const additionalBreaks = Math.floor(proceedingHours / 4);

      computedHours -= additionalBreaks;
    }

    return computedHours;
  }

  private getComputedAterDutyHours(hours: number) {
    let deduction = 0;
    if (hours >= 4) deduction = Math.floor(hours / 4);

    return hours - deduction;
  }

  /** employees not separated (latest NOSI/NOSA is not 'inactive') */
  private async getActiveEmployeeIds(employeeIds: string[]): Promise<Set<string>> {
    if (employeeIds.length === 0) return new Set();
    const rows = (await this.overtimeApplicationService.rawQuery(
      `SELECT _id id FROM ${process.env.HRMS_DB_NAME}employees WHERE _id IN (?) AND ${process.env.HRMS_DB_NAME}is_active_employee(_id, CURDATE()) = 1;`,
      [employeeIds]
    )) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Employees on the overtimes (last 90 days) filed by someone whose supervisor (HRMS get_employee_supervisor,
   * which skips separated managers) is this manager. The org-based approval list misses these when the filer's
   * own manager is separated, e.g. a division / department whose manager retired.
   */
  /**
   * employee details for the approval lists; an employee HRMS cannot return (e.g. separated, position removed)
   * no longer fails the whole list: name and company id come from the employees table
   */
  private async getBasicEmployeeDetailsOrFallback(employeeId: string) {
    try {
      const details = await this.employeeService.getBasicEmployeeDetailsByEmployeeId(employeeId);
      if (details?.assignment) return details;
    } catch (error) {
      Logger.warn(`OT approvals: no HRMS details for employee ${employeeId}`);
    }
    const row = (
      (await this.overtimeApplicationService.rawQuery(
        `SELECT company_id companyId, ${process.env.HRMS_DB_NAME}get_employee_fullname2(_id) employeeFullName
           FROM ${process.env.HRMS_DB_NAME}employees WHERE _id = ?`,
        [employeeId]
      )) as { companyId: string; employeeFullName: string }[]
    )[0];
    return {
      userId: employeeId,
      companyId: row?.companyId ?? null,
      employeeFullName: row?.employeeFullName ?? 'N/A',
      photoUrl: null,
      assignment: { id: null, name: 'N/A', positionId: null, positionTitle: 'N/A' },
    };
  }

  /**
   * Supervisors who filed overtimes in the last 90 days and whose supervisor is this manager (e.g. when the org's own
   * manager is separated). Only the overtimes they filed are added to the manager's approvals: adding their employees
   * instead would pull in every other overtime of those employees, filed by other divisions.
   */
  private async getDirectReportFilers(managerId: string): Promise<string[]> {
    // the supervisor is compared here, not in SQL: the HRMS function returns another collation than the EMS connection
    // (prod: "Illegal mix of collations" on get_employee_supervisor(...) = ?)
    const filers = (await this.overtimeApplicationService.rawQuery(
      `SELECT f.filer, ${process.env.HRMS_DB_NAME}get_employee_supervisor(f.filer) supervisor FROM (
          SELECT DISTINCT COALESCE(ois.employee_id_fk, oa.manager_id_fk) filer
            FROM overtime_application oa
            LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk
           WHERE oa.planned_date >= DATE_ADD(NOW(), INTERVAL -120 DAY)
        ) f
       WHERE f.filer IS NOT NULL`
    )) as { filer: string; supervisor: string }[];
    return filers.filter((f) => f.filer !== managerId && f.supervisor === managerId).map((f) => f.filer);
  }
}
