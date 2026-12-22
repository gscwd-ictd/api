import { LeaveApplicationStatus, OvertimeStatus, PassSlipApprovalStatus } from '@gscwd-api/utils';
import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { EmployeesService } from '../../employees/core/employees.service';
import { PassSlipService } from '../../pass-slip/core/pass-slip.service';
import { OrganizationService } from '../../organization/core/organization.service';
import dayjs = require('dayjs');
import { OvertimeService } from '../../overtime/core/overtime.service';
import { DailyTimeRecordService } from '../../daily-time-record/core/daily-time-record.service';

@Injectable()
export class StatsService {
  constructor(
    private readonly passSlipService: PassSlipService,
    private readonly employeeService: EmployeesService,
    private readonly organizationService: OrganizationService,
    private readonly overtimeService: OvertimeService,
    private readonly dailyTimeRecordService: DailyTimeRecordService
  ) {}

  async countAllPendingApplicationsForManager(employeeId: string) {
    try {
      //1. get manager organization id
      const managerOrgId = (await this.employeeService.getEmployeeDetails(employeeId)).assignment.id;
      //2. get employeeIds from organization id
      const employeesUnderOrgId = await this.employeeService.getEmployeesByOrgId(managerOrgId);

      const employeeIds = await Promise.all(
        employeesUnderOrgId.map(async (employee) => {
          return employee.value;
        })
      );
      const pendingPassSlipsCount = (
        await this.passSlipService.rawQuery(
          `
          SELECT count(ps.pass_slip_id) passSlipCount
            FROM pass_slip ps INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
          WHERE supervisor_id_fk = ? AND (status = ? OR status = ?) 
    `,
          [employeeId, PassSlipApprovalStatus.FOR_SUPERVISOR_APPROVAL, PassSlipApprovalStatus.FOR_DISPUTE]
        )
      )[0].passSlipCount;

      const pendingOvertimeAccomplishmentApprovalsCount = (
        await this.passSlipService.rawQuery(
          `
            SELECT count(DISTINCT oe.overtime_employee_id) overtimeAccomplishmentApprovalCount 
            FROM overtime_application oa
              INNER JOIN overtime_approval oapp ON oapp.overtime_application_id_fk = oa.overtime_application_id
              INNER JOIN overtime_employee oe ON oa.overtime_application_id = oe.overtime_application_id_fk
              INNER JOIN overtime_accomplishment oacc ON oacc.overtime_employee_id_fk = oe.overtime_employee_id
            WHERE 
            oacc.accomplishments IS NOT NULL AND encoded_time_in IS NOT NULL AND encoded_time_out IS NOT NULL 
            AND oacc.status = ? AND oapp.manager_id_fk = ?;
      `,
          [OvertimeStatus.PENDING, employeeId]
        )
      )[0].overtimeAccomplishmentApprovalCount;

      const pendingOvertimesCount = await this.overtimeService.getOvertimeApplicationsForManagerApprovalCount(employeeId);

      const pendingLeavesCount = (
        await this.passSlipService.rawQuery(
          `
          SELECT count(leave_application_id) leaveCount FROM leave_application WHERE supervisor_id_fk = ? AND status = ?;
      `,
          [employeeId, LeaveApplicationStatus.FOR_SUPERVISOR_APPROVAL]
        )
      )[0].leaveCount;

      return { pendingPassSlipsCount, pendingLeavesCount, pendingOvertimesCount, pendingOvertimeAccomplishmentApprovalsCount };
    } catch (error) {
      throw new InternalServerErrorException();
    }
  }

  async getLatesPerDepartment() {
    try {
      const depts = (await this.organizationService.getAllDepartmentsAndOgm()).map((dept) => ({ _id: dept._id, code: dept.code }));

      const result = await Promise.all(
        depts.map(async (dep) => {
          const { _id, code } = dep;
          let lates = 0;
          const companyIds = await this.employeeService.getCompanyIdsByOrgId(_id);

          const latesCountPerDepartment = await Promise.all(
            companyIds.map(async (_companyId) => {
              const { companyId } = _companyId;
              const dateFrom = dayjs(dayjs().year() + '-' + (dayjs().month() + 1).toString() + '-' + '1').toDate();
              const dateTo = dayjs().toDate();
              const reportOnAttendance = (
                await this.passSlipService.rawQuery(`CALL sp_generate_report_on_attendance(?,?,?);`, [
                  companyId,
                  dayjs(dateFrom).format('YYYY-MM-DD'),
                  dayjs(dateTo).format('YYYY-MM-DD'),
                ])
              )[0][0] as {
                numberOfTimesLate: number;
              };
              lates += typeof reportOnAttendance === 'undefined' ? 0 : reportOnAttendance.numberOfTimesLate;
            })
          );
          return { code, lates };
        })
      );
      const labels = result.map((res) => res.code);
      const data = result.map((res) => res.lates);
      return {
        labels,
        data,
      };
    } catch (error) {
      console.log(error);
    }
  }

  async getDashBoardCount() {
    return (
      await this.passSlipService.rawQuery(`
           SELECT 
            (SELECT COUNT(leave_application_id) FROM leave_application WHERE status = 'for hrmo credit certification') pendingLeaveApplications,
            (SELECT COUNT(leave_application_id) FROM leave_application la
				        INNER JOIN leave_application_dates lad ON la.leave_application_id = lad.leave_application_id_fk
             WHERE lad.status = 'for cancellation') pendingLeaveCancellations,
            (SELECT COUNT(overtime_application_id) FROM overtime_application WHERE date_format(planned_date,'%Y') = year(now())) overtimeApplications, 
            (SELECT COUNT(pass_slip_approval_id) FROM pass_slip_approval WHERE status='for hrmo approval' OR 'awaiting medical certificate') pendingPassSlips;      
      `)
    )[0];
  }

  /**
   * Attendance of one day for the EMS dashboard: every active employee (Board of Directors excluded) in one group,
   * in this order: on leave, on time, late, travel order, official business, rest day, holiday, no time-in yet.
   */
  async getAttendanceToday(dateInput?: string) {
    const date = dateInput && /^\d{4}-\d{2}-\d{2}$/.test(dateInput) ? dateInput : dayjs().format('YYYY-MM-DD');
    const hrms = process.env.HRMS_DB_NAME;
    const q = (sql: string, params: unknown[] = []) => this.passSlipService.rawQuery(sql, params) as Promise<any[]>;
    // EMS and HR data are read separately and matched here: no join across the two databases (their collations can differ)
    const [holiday] = (await q(`SELECT name FROM holidays WHERE holiday_date = ? LIMIT 1;`, [date])) as { name: string }[];
    const staff = (await q(
      `SELECT emp._id employeeId, emp.company_id companyId, ${hrms}get_employee_fullname2(emp._id) name, ${hrms}get_employee_assignment(emp._id) assignment
         FROM ${hrms}employees emp
        INNER JOIN ${hrms}plantilla_positions pp ON pp.employee_id_fk = emp._id
        WHERE pp.nature_of_appointment <> 'board of directors' AND ${hrms}is_active_employee(emp._id, ?) = 1;`,
      [date]
    )) as { employeeId: string; companyId: string; name: string; assignment: string }[];

    // time-in: the saved DTR (it has HR's corrections), else the first face scan of the day straight from the face
    // scan (IVMS) service. The DTR row is only saved when someone opens the employee's DTR, so without the face scans
    // most employees would show no time-in.
    const timeIns = new Map<string, string>();
    try {
      for (const r of await this.dailyTimeRecordService.getFirstFaceScansByDate(date))
        if (r?.id && r.timeIn) timeIns.set(String(r.id).replace('-', ''), r.timeIn);
    } catch {
      // face scan service down: the saved DTRs still count
    }
    for (const r of await q(
      `SELECT company_id_fk companyId, TIME_FORMAT(time_in, '%H:%i') timeIn FROM daily_time_record
        WHERE dtr_date = ? AND deleted_at IS NULL AND time_in IS NOT NULL;`,
      [date]
    ))
      timeIns.set(String(r.companyId).replace('-', ''), r.timeIn);

    // latest schedule covering the date
    const schedules = new Map<string, string>();
    for (const r of await q(
      `SELECT es.employee_id_fk employeeId, TIME_FORMAT(s.time_in, '%H:%i') timeIn FROM employee_schedule es
        INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk
        WHERE ? BETWEEN es.date_from AND es.date_to ORDER BY es.date_from DESC, es.created_at DESC;`,
      [date]
    ))
      if (!schedules.has(r.employeeId)) schedules.set(r.employeeId, r.timeIn);

    const leaves = new Map<string, string>();
    for (const r of await q(
      `SELECT la.employee_id_fk employeeId, lb.leave_name leaveName FROM leave_application_dates lad
        INNER JOIN leave_application la ON la.leave_application_id = lad.leave_application_id_fk
        INNER JOIN leave_benefits lb ON lb.leave_benefits_id = la.leave_benefits_id_fk
        WHERE lad.leave_date = ? AND lad.status = 'approved' AND la.status = 'approved';`,
      [date]
    ))
      if (!leaves.has(r.employeeId)) leaves.set(r.employeeId, r.leaveName);

    const ids = async (sql: string, params: unknown[]) => new Set((await q(sql, params)).map((r) => r.employeeId as string));
    const travel = await ids(
      `SELECT DISTINCT tro.employee_id_fk employeeId FROM travel_order tro
        INNER JOIN travel_order_itinerary troi ON troi.travel_order_id_fk = tro.travel_order_id WHERE troi.schedule_date = ?;`,
      [date]
    );
    const restDays = await ids(
      `SELECT DISTINCT erd.employee_id_fk employeeId FROM employee_rest_day erd
        INNER JOIN employee_rest_days erds ON erds.employee_rest_day_id_fk = erd.employee_rest_day_id
        WHERE ? BETWEEN erd.date_from AND erd.date_to AND DATE_FORMAT(?, '%w') = erds.rest_day;`,
      [date, date]
    );
    // the pass slip type is compared here, not in SQL: comparing the function's text with a literal fails when
    // the database and the connection use different collations
    const officialBusiness = new Set(
      (
        await q(
          `SELECT DISTINCT ps.employee_id_fk employeeId, get_pass_slip_abbreviation(ps.nature_of_business) abbreviation FROM pass_slip ps
            INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
            WHERE DATE(ps.date_of_application) = ?
              AND psa.status IN ('approved','ongoing','used','approved with medical certificate','approved without medical certificate');`,
          [date]
        )
      )
        .filter((r) => String(r.abbreviation ?? '').toUpperCase() === 'OB')
        .map((r) => r.employeeId as string)
    );

    const rows = staff
      .map((e) => ({
        ...e,
        timeIn: timeIns.get(String(e.companyId ?? '').replace('-', '')) ?? null,
        scheduleTimeIn: schedules.get(e.employeeId) ?? null,
        leaveName: leaves.get(e.employeeId) ?? null,
        travelOrders: travel.has(e.employeeId) ? 1 : 0,
        restDay: restDays.has(e.employeeId) ? 1 : 0,
        officialBusiness: officialBusiness.has(e.employeeId) ? 1 : 0,
      }))
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));

    const GROUPS = [
      { key: 'leave', label: 'On leave' },
      { key: 'onTime', label: 'On time' },
      { key: 'late', label: 'Late' },
      { key: 'travel', label: 'Travel order' },
      { key: 'ob', label: 'Official business' },
      { key: 'restDay', label: 'Rest day' },
      { key: 'holiday', label: 'Holiday' },
      { key: 'noTimeIn', label: 'No time-in yet' },
    ];
    const employees = rows.map((r) => {
      let group = 'noTimeIn';
      let detail = '';
      if (r.leaveName) [group, detail] = ['leave', r.leaveName];
      else if (r.timeIn) {
        group = r.scheduleTimeIn && r.timeIn > r.scheduleTimeIn ? 'late' : 'onTime';
        detail = `In ${r.timeIn}${r.scheduleTimeIn ? ` (schedule ${r.scheduleTimeIn})` : ''}`;
      } else if (Number(r.travelOrders) > 0) group = 'travel';
      else if (Number(r.officialBusiness) > 0) group = 'ob';
      else if (Number(r.restDay) > 0) group = 'restDay';
      else if (holiday) [group, detail] = ['holiday', holiday.name];
      return { name: r.name, assignment: r.assignment, group, detail };
    });
    return {
      date,
      holiday: holiday?.name ?? null,
      total: employees.length,
      groups: GROUPS.map((g) => ({ ...g, count: employees.filter((e) => e.group === g.key).length })),
      employees,
    };
  }
}
