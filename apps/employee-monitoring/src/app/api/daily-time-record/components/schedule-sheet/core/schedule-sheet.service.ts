import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { ScheduleSheetView } from '@gscwd-api/models';
import { ScheduleBase } from '@gscwd-api/utils';
import { Injectable } from '@nestjs/common';
import { SUPER_USER_LOG_ID } from '../../../../user-logs/core/user-logs.service';

/** the signed-in EMS user (express session) */
export type ScheduleSheetUser = { employeeId?: string; isSuperUser?: boolean } | undefined;

/** id saved in employee_schedule.created_by for the signed-in user */
export const scheduleSheetOwnerId = (user: ScheduleSheetUser) => (user?.isSuperUser ? SUPER_USER_LOG_ID : user?.employeeId ?? null);

@Injectable()
export class ScheduleSheetService extends CrudHelper<ScheduleSheetView> {
  constructor(private readonly crudService: CrudService<ScheduleSheetView>) {
    super(crudService);
  }

  /** super user and HR personnel (Human Resource Department and its divisions) see every scheduling sheet */
  async canViewAllScheduleSheets(user: ScheduleSheetUser) {
    if (!user) return false;
    if (user.isSuperUser) return true;
    if (!user.employeeId) return false;
    const hrms = process.env.HRMS_DB_NAME;
    const hrDepartmentCode = process.env.HR_DEPARTMENT_CODE || 'HRD';
    const rows = (await this.rawQuery(
      `SELECT 1 isHr FROM ${hrms}plantilla_positions pp
        WHERE pp.employee_id_fk = ? AND (
          EXISTS (SELECT 1 FROM ${hrms}department_positions dpp INNER JOIN ${hrms}departments dp ON dp._id = dpp.department_id_fk
                   WHERE dpp.position_id_fk = pp._id AND dp.code = ?)
          OR EXISTS (SELECT 1 FROM ${hrms}division_positions dvp INNER JOIN ${hrms}divisions dv ON dv._id = dvp.division_id_fk
                     INNER JOIN ${hrms}departments dp ON dp._id = dv.department_id_fk
                   WHERE dvp.position_id_fk = pp._id AND dp.code = ?))
        LIMIT 1;`,
      [user.employeeId, hrDepartmentCode, hrDepartmentCode]
    )) as { isHr: number }[];
    return rows.length > 0;
  }

  /** scheduling sheets of one schedule base; users other than super user / HR see only the sheets they added */
  async getAllScheduleSheet(scheduleBase: ScheduleBase, user?: ScheduleSheetUser) {
    const order = { dateFrom: 'DESC', customGroupName: 'ASC' } as const;
    if (await this.canViewAllScheduleSheets(user)) return await this.crud().findAll({ find: { order, where: { scheduleBase } } });
    const owner = scheduleSheetOwnerId(user);
    if (!owner) return [];
    return await this.crud().findAll({ find: { order, where: { scheduleBase, createdBy: owner } } });
  }
}
