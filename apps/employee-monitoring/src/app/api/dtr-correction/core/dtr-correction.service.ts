import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { ApproveDtrCorrectionDto, CreateDtrCorrectionDto, DtrCorrection } from '@gscwd-api/models';
import { DtrCorrectionStatus, DtrCorrectionsType } from '@gscwd-api/utils';
import { BadRequestException, HttpException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { checkTimeLogCorrection, TlcLogs } from '../utils/time-log-correction.util';
import { EmployeesService } from '../../employees/core/employees.service';
import { DailyTimeRecordService } from '../../daily-time-record/core/daily-time-record.service';
import { timeout } from 'rxjs';

@Injectable()
export class DtrCorrectionService extends CrudHelper<DtrCorrection> {
  constructor(
    private readonly crudService: CrudService<DtrCorrection>,
    private readonly employeeService: EmployeesService,
    private readonly dailyTimeRecordService: DailyTimeRecordService
  ) {
    super(crudService);
  }

  /** the schedule of the employee on the DTR date (same rule as the DTR: shortest range wins, then the latest added) */
  private async getScheduleOnDate(companyId: string, dtrDate: string) {
    const hrms = process.env.HRMS_DB_NAME;
    const rows = (await this.rawQuery(
      `SELECT a.timeIn, a.timeOut, a.shift FROM (
         SELECT s.time_in timeIn, s.time_out timeOut, s.shift shift, DATEDIFF(es.date_to, es.date_from) duration, es.created_at createdAt,
                GROUP_CONCAT(emrs.rest_day) restDays, DATE(es.date_from) = DATE(es.date_to) single
           FROM employee_schedule es
          INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk
           LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk
                AND emr.date_from = DATE(es.date_from) AND emr.date_to <=> DATE(es.date_to)
           LEFT JOIN employee_rest_days emrs ON emrs.employee_rest_day_id_fk = emr.employee_rest_day_id
          WHERE es.employee_id_fk = (SELECT _id FROM ${hrms}employees WHERE company_id = ? LIMIT 1)
            AND ? BETWEEN DATE(es.date_from) AND DATE(es.date_to)
          GROUP BY es.employee_schedule_id, s.schedule_id, es.created_at, es.date_from, es.date_to) a
        WHERE a.restDays IS NOT NULL OR a.single = 1
        ORDER BY a.duration ASC, a.createdAt DESC LIMIT 1;`,
      [companyId, dtrDate]
    )) as { timeIn: string; timeOut: string; shift: string }[];
    return rows[0] ?? null;
  }

  /** refuses impossible corrections (see time-log-correction.util) */
  private async assertValidCorrection(companyId: string, dtrDate: string, logs: TlcLogs) {
    if (!logs.timeIn || !logs.timeOut) throw new BadRequestException('Time in and time out are required.');
    const schedule = await this.getScheduleOnDate(companyId, dtrDate);
    const { error } = checkTimeLogCorrection(logs, schedule);
    if (error) throw new BadRequestException(error);
  }

  /** the employee edits a time log correction that is still for approval */
  async updateDtrCorrection(id: string, dto: { timeIn?: string; lunchOut?: string; lunchIn?: string; timeOut?: string; remarks?: string; companyId?: string }) {
    const rows = (await this.rawQuery(
      `SELECT dc.status, dtr.company_id_fk companyId, DATE_FORMAT(dtr.dtr_date, '%Y-%m-%d') dtrDate
         FROM dtr_correction dc INNER JOIN daily_time_record dtr ON dtr.daily_time_record_id = dc.daily_time_record_id_fk
        WHERE dc.dtr_correction_id = ?;`,
      [id]
    )) as { status: string; companyId: string; dtrDate: string }[];
    const current = rows[0];
    if (!current) throw new NotFoundException('Time log correction not found.');
    if (dto.companyId && dto.companyId !== current.companyId) throw new BadRequestException('This time log correction is not yours.');
    if (current.status !== DtrCorrectionStatus.FOR_APPROVAL)
      throw new BadRequestException('This time log correction was already acted on by your manager and can no longer be edited.');
    const logs = { timeIn: dto.timeIn || null, lunchOut: dto.lunchOut || null, lunchIn: dto.lunchIn || null, timeOut: dto.timeOut || null };
    await this.assertValidCorrection(current.companyId, current.dtrDate, logs);
    if (!dto.remarks || !dto.remarks.trim()) throw new BadRequestException('Please enter the reason.');
    // only while still for approval (a manager acting at the same moment wins)
    const result = (await this.rawQuery(
      `UPDATE dtr_correction SET time_in = ?, lunch_out = ?, lunch_in = ?, time_out = ?, remarks = ?
        WHERE dtr_correction_id = ? AND status = ?;`,
      [logs.timeIn, logs.lunchOut, logs.lunchIn, logs.timeOut, dto.remarks.trim(), id, DtrCorrectionStatus.FOR_APPROVAL]
    )) as { affectedRows?: number };
    if (!result?.affectedRows)
      throw new BadRequestException('This time log correction was already acted on by your manager and can no longer be edited.');
    return { id, ...logs, remarks: dto.remarks.trim(), status: DtrCorrectionStatus.FOR_APPROVAL };
  }

  async addDtrCorrection(createDtrCorrectionDto: CreateDtrCorrectionDto) {
    const { lunchIn, lunchOut, timeIn, timeOut, companyId, dtrDate } = createDtrCorrectionDto;
    await this.assertValidCorrection(companyId, String(dtrDate).slice(0, 10), {
      timeIn: timeIn as unknown as string,
      lunchOut: lunchOut as unknown as string,
      lunchIn: lunchIn as unknown as string,
      timeOut: timeOut as unknown as string,
    });
    try {
      const { lunchIn, lunchOut, timeIn, timeOut, companyId, dtrDate, dtrId, remarks } = createDtrCorrectionDto;
      let _dtrId = null;

      const dtrIdByCompanyIdAndDate = await this.dailyTimeRecordService.crud().findOneOrNull({ find: { where: { dtrDate, companyId } } });

      if (dtrId === null && dtrIdByCompanyIdAndDate === null) {
        _dtrId = await this.dailyTimeRecordService.createDtrOnce({
          dto: {
            companyId,
            timeIn: null,
            timeOut: null,
            lunchIn: null,
            lunchOut: null,
            dtrDate,
            hasCorrection: true,
          },
        });
      }

      // history: the DTR as it is now, before the correction
      const original = dtrIdByCompanyIdAndDate ?? (dtrId ? await this.dailyTimeRecordService.crud().findOneOrNull({ find: { where: { id: dtrId as unknown as string } } }) : null);
      return await this.crudService.create({
        dto: {
          timeIn,
          lunchOut,
          lunchIn,
          timeOut,
          remarks,
          originalTimeIn: ((original?.timeIn ?? null) as unknown as string),
          originalLunchOut: ((original?.lunchOut ?? null) as unknown as string),
          originalLunchIn: ((original?.lunchIn ?? null) as unknown as string),
          originalTimeOut: ((original?.timeOut ?? null) as unknown as string),
          originalSavedAt: new Date(),
          status: DtrCorrectionStatus.FOR_APPROVAL,
          dtrId: dtrId === null ? (dtrIdByCompanyIdAndDate === null ? _dtrId : dtrIdByCompanyIdAndDate) : dtrId,
        },
      });
    } catch (error) {
      console.log(error);
      throw new InternalServerErrorException(error.message);
    }
  }

  /**
   * Time log corrections the manager approves: employees under the manager (HRMS), adjusted for temporary
   * reassignments (HRMS employee_temporary_assignment, active): during the reassignment the employee's corrections go
   * to the supervisor of the org they are reassigned to (same as pass slips, leaves and overtime), not to the home org.
   */
  private async getTimeLogApprovalScope(managerId: string) {
    const hrms = process.env.HRMS_DB_NAME;
    const companyIds = (await this.employeeService.getEmployeesUnderSupervisor(managerId)).map((emp) => emp.companyId);
    // the supervisor is compared in JS: the HRMS function returns another collation than the EMS connection
    const reassigned = (await this.rawQuery(
      `SELECT e.company_id companyId, ${hrms}get_employee_supervisor(e._id) supervisor,
              (SELECT s.company_id FROM ${hrms}employees s WHERE s._id = ${hrms}get_employee_supervisor(e._id)) supervisorCompanyId,
              DATE_FORMAT(t.date_from, '%Y-%m-%d') dateFrom, DATE_FORMAT(t.date_to, '%Y-%m-%d') dateTo
         FROM ${hrms}employee_temporary_assignment t
        INNER JOIN ${hrms}employees e ON e._id = t.employee_id_fk
        WHERE t.status = 'active' AND t.deleted_at IS NULL
          AND t.date_from <= CURDATE() AND (t.date_to IS NULL OR t.date_to >= CURDATE())`
    )) as { companyId: string; supervisor: string; supervisorCompanyId: string; dateFrom: string; dateTo: string | null }[];

    // the new supervisor is this manager or someone under this manager (e.g. a division head of this department)
    const reportsHere = (r: { supervisor: string; supervisorCompanyId: string }) =>
      r.supervisor === managerId || companyIds.includes(r.supervisorCompanyId);
    const reassignedIn = reassigned.filter((r) => reportsHere(r));
    const reassignedOut = reassigned.filter((r) => !reportsHere(r) && companyIds.includes(r.companyId));
    const inPeriod = (r: { dateFrom: string; dateTo: string | null }, date: string) =>
      date >= r.dateFrom && (r.dateTo === null || date <= r.dateTo);

    return {
      companyIds: Array.from(new Set([...companyIds, ...reassignedIn.map((r) => r.companyId)])),
      /** does this manager approve the correction of this employee on this DTR date? */
      covers: (companyId: string, dtrDate: string) => {
        const incoming = reassignedIn.filter((r) => r.companyId === companyId);
        if (incoming.length > 0 && !companyIds.includes(companyId)) return incoming.some((r) => inPeriod(r, dtrDate));
        return !reassignedOut.some((r) => r.companyId === companyId && inPeriod(r, dtrDate));
      },
    };
  }

  async getPendingDtrCorrections(employeeId: string) {
    try {
      const scope = await this.getTimeLogApprovalScope(employeeId);
      if (scope.companyIds.length === 0) return 0;
      const pending = (await this.rawQuery(
        `
              SELECT dtr.company_id_fk companyId, DATE_FORMAT(dtr.dtr_date,'%Y-%m-%d') dtrDate
                FROM dtr_correction dtrc 
              INNER JOIN 
                daily_time_record dtr ON dtr.daily_time_record_id = dtrc.daily_time_record_id_fk
              WHERE dtrc.status = 'for approval' AND company_id_fk IN (?);`,
        [scope.companyIds]
      )) as { companyId: string; dtrDate: string }[];
      return pending.filter((p) => scope.covers(p.companyId, p.dtrDate)).length;
    } catch (error) {
      return 0;
    }
  }

  async getDtrCorrections(employeeId: any): Promise<DtrCorrectionsType[]> {
    //get company id of supervised employees

    const scope = await this.getTimeLogApprovalScope(employeeId);
    if (scope.companyIds.length === 0) return [];

    const dtrCorrections = (await this.rawQuery(
      `
        SELECT 
          dtrc.dtr_correction_id id,
          dtr.daily_time_record_id dtrId,
          dtr.company_id_fk companyId,
          DATE_FORMAT(dtr.dtr_date,'%Y-%m-%d') dtrDate,
          IF(dtrc.original_saved_at IS NOT NULL, dtrc.original_time_in, IF(dtrc.status = 'approved', NULL, dtr.time_in)) dtrTimeIn,
          dtrc.time_in correctedTimeIn,
          IF(dtrc.original_saved_at IS NOT NULL, dtrc.original_lunch_out, IF(dtrc.status = 'approved', NULL, dtr.lunch_out)) dtrLunchOut,
          dtrc.lunch_out correctedLunchOut,
          IF(dtrc.original_saved_at IS NOT NULL, dtrc.original_lunch_in, IF(dtrc.status = 'approved', NULL, dtr.lunch_in)) dtrLunchIn,
          dtrc.lunch_in correctedLunchIn,
          IF(dtrc.original_saved_at IS NOT NULL, dtrc.original_time_out, IF(dtrc.status = 'approved', NULL, dtr.time_out)) dtrTimeOut,
          (dtrc.original_saved_at IS NULL AND dtrc.status = 'approved') originalNotRecorded,
          dtrc.time_out correctedTimeOut,
          dtrc.\`status\` \`status\`,
          dtrc.remarks remarks
        FROM dtr_correction dtrc 
        INNER JOIN daily_time_record dtr ON dtr.daily_time_record_id = dtrc.daily_time_record_id_fk 
        WHERE dtr.company_id_fk IN (?) AND dtr.dtr_date >= DATE_ADD(CURDATE(), INTERVAL -120 DAY)
        ORDER BY dtrc.status ASC, DATE_FORMAT(dtr.dtr_date,'%Y-%m-%d') DESC;
    `,
      [scope.companyIds]
    )) as DtrCorrectionsType[];
    const dtrCorrectionsInScope = dtrCorrections.filter((d) => scope.covers(d.companyId, String(d.dtrDate)));

    const dtrCorrectionsWithEmployeeName = await Promise.all(
      dtrCorrectionsInScope.map(async (dtrCorrection) => {
        const { companyId, ...restOfDtrCorrection } = dtrCorrection;
        const employeeFullName = (await this.employeeService.getEmployeeDetailsByCompanyId(companyId)).employeeFullName;
        return { companyId, employeeFullName, ...restOfDtrCorrection };
      })
    );

    return dtrCorrectionsWithEmployeeName;
  }

  /**
   * All time log correction (TLC) requests for HR, newest first: employee, DTR date, original and corrected
   * time logs, status and remarks. Optional filters: DTR date range and status.
   */
  async getAllDtrCorrectionsForHr(dateFrom?: string, dateTo?: string, status?: string) {
    const hrms = process.env.HRMS_DB_NAME;
    const where: string[] = ['dtrc.deleted_at IS NULL'];
    const params: string[] = [];
    if (dateFrom) {
      where.push('dtr.dtr_date >= ?');
      params.push(dateFrom);
    }
    if (dateTo) {
      where.push('dtr.dtr_date <= ?');
      params.push(dateTo);
    }
    if (status) {
      where.push('dtrc.status = ?');
      params.push(status);
    }
    return await this.rawQuery(
      `SELECT
          dtrc.dtr_correction_id id,
          dtr.daily_time_record_id dtrId,
          dtr.company_id_fk companyId,
          emp._id employeeId,
          ${hrms}get_employee_fullname2(emp._id) employeeFullName,
          ${hrms}get_employee_assignment(emp._id) assignment,
          DATE_FORMAT(dtr.dtr_date, '%Y-%m-%d') dtrDate,
          IF(dtrc.original_saved_at IS NOT NULL, TIME_FORMAT(dtrc.original_time_in, '%H:%i'), IF(dtrc.status = 'approved', NULL, TIME_FORMAT(dtr.time_in, '%H:%i'))) dtrTimeIn,
          TIME_FORMAT(dtrc.time_in, '%H:%i') correctedTimeIn,
          IF(dtrc.original_saved_at IS NOT NULL, TIME_FORMAT(dtrc.original_lunch_out, '%H:%i'), IF(dtrc.status = 'approved', NULL, TIME_FORMAT(dtr.lunch_out, '%H:%i'))) dtrLunchOut,
          TIME_FORMAT(dtrc.lunch_out, '%H:%i') correctedLunchOut,
          IF(dtrc.original_saved_at IS NOT NULL, TIME_FORMAT(dtrc.original_lunch_in, '%H:%i'), IF(dtrc.status = 'approved', NULL, TIME_FORMAT(dtr.lunch_in, '%H:%i'))) dtrLunchIn,
          TIME_FORMAT(dtrc.lunch_in, '%H:%i') correctedLunchIn,
          IF(dtrc.original_saved_at IS NOT NULL, TIME_FORMAT(dtrc.original_time_out, '%H:%i'), IF(dtrc.status = 'approved', NULL, TIME_FORMAT(dtr.time_out, '%H:%i'))) dtrTimeOut,
          (dtrc.original_saved_at IS NULL AND dtrc.status = 'approved') originalNotRecorded,
          TIME_FORMAT(dtrc.time_out, '%H:%i') correctedTimeOut,
          dtrc.status status,
          dtrc.remarks remarks,
          DATE_FORMAT(dtrc.created_at, '%Y-%m-%d %H:%i') dateFiled,
          IF(dtrc.status = 'for approval', NULL, DATE_FORMAT(dtrc.updated_at, '%Y-%m-%d %H:%i')) dateActed
        FROM dtr_correction dtrc
        INNER JOIN daily_time_record dtr ON dtr.daily_time_record_id = dtrc.daily_time_record_id_fk
        LEFT JOIN ${hrms}employees emp ON emp.company_id = dtr.company_id_fk
       WHERE ${where.join(' AND ')}
       ORDER BY dtrc.created_at DESC;`,
      params
    );
  }

  async approvalOfDtrCorrection(approveDtrCorrectionDto: ApproveDtrCorrectionDto) {
    const { id, status } = approveDtrCorrectionDto;
    const result = await this.crud().update({ dto: { status }, updateBy: { id } });
    if (result.affected > 0) {
      if (status === 'approved') {
        const correctedDtr = await this.crudService.findOne({
          find: {
            select: { id: true, dtrId: { id: true }, timeIn: true, lunchOut: true, lunchIn: true, timeOut: true },
            where: { id },
            relations: { dtrId: true },
          },
        });

        const { dtrId, lunchIn, lunchOut, timeIn, timeOut } = correctedDtr;
        // history: keep the DTR as it was just before the correction is applied
        await this.rawQuery(
          `UPDATE dtr_correction dtrc INNER JOIN daily_time_record dtr ON dtr.daily_time_record_id = dtrc.daily_time_record_id_fk
              SET dtrc.original_time_in = dtr.time_in, dtrc.original_lunch_out = dtr.lunch_out, dtrc.original_lunch_in = dtr.lunch_in,
                  dtrc.original_time_out = dtr.time_out, dtrc.original_saved_at = NOW()
            WHERE dtrc.dtr_correction_id = ?;`,
          [id]
        );
        const dtrUpdateResult = await this.dailyTimeRecordService
          .crud()
          .update({ dto: { timeIn, timeOut, lunchIn, lunchOut, hasCorrection: true }, updateBy: { id: dtrId.id } });
        if (dtrUpdateResult.affected > 0) return approveDtrCorrectionDto;
      }
      return approveDtrCorrectionDto;
    }
  }
}
