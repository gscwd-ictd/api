import { ScheduleBase } from '@gscwd-api/utils';
import { ViewColumn, ViewEntity } from 'typeorm';

@ViewEntity({
  name: 'schedule_sheet_view',
  expression: `
    SELECT 
      cg.custom_group_id id,
      cg.name customGroupName,
      s.schedule_id scheduleId,
      s.name scheduleName, 
      es.date_from dateFrom, 
      es.date_to dateTo,
      s.schedule_base scheduleBase,
      MAX(es.created_by) createdBy
    FROM custom_groups cg 
      INNER JOIN employee_schedule es ON es.custom_group_id_fk = cg.custom_group_id 
      INNER JOIN \`schedule\` s ON es.schedule_id_fk = s.schedule_id 
    GROUP BY id, customGroupName, dateFrom, dateTo, scheduleName, scheduleId, scheduleBase
    `,
})
export class ScheduleSheetView {
  @ViewColumn()
  id: string;

  @ViewColumn()
  customGroupName: string;

  @ViewColumn()
  scheduleId: string;

  @ViewColumn()
  scheduleName: string;

  @ViewColumn()
  scheduleBase: ScheduleBase;

  @ViewColumn()
  dateFrom: string;

  @ViewColumn()
  dateTo: string;

  @ViewColumn()
  createdBy: string | null;
}
