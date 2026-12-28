import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { CreateCustomGroupMembersDto, CreateCustomGroupsDto, CustomGroups, UpdateCustomGroupsDto } from '@gscwd-api/models';
import { BadRequestException, Injectable, InternalServerErrorException } from '@nestjs/common';
import dayjs = require('dayjs');
import { EmployeeRestDaysService } from '../../daily-time-record/components/employee-schedule/components/employee-rest-day/components/employee-rest-days/core/employee-rest-days.service';
import { ScheduleSheetService, ScheduleSheetUser } from '../../daily-time-record/components/schedule-sheet/core/schedule-sheet.service';
import { CustomGroupMembersService } from '../components/custom-group-members/core/custom-group-members.service';
import { ScheduleBase } from '@gscwd-api/utils';

@Injectable()
export class CustomGroupsService extends CrudHelper<CustomGroups> {
  constructor(
    private readonly crudService: CrudService<CustomGroups>,
    private readonly customGroupMembersService: CustomGroupMembersService,
    private readonly scheduleSheetService: ScheduleSheetService,
    private readonly employeeRestDaysService: EmployeeRestDaysService
  ) {
    super(crudService);
  }

  async createCustomGroup(customGroupDto: CreateCustomGroupsDto) {
    return await this.crudService.create({
      dto: customGroupDto,
      onError: () => new InternalServerErrorException(),
    });
  }

  async unassignCustomGroupMembers(customGroupMembersDto: CreateCustomGroupMembersDto) {
    return await this.customGroupMembersService.unassignCustomGroupMembers(customGroupMembersDto);
  }

  async addCustomGroupMembers(customGroupMemberDto: CreateCustomGroupMembersDto) {
    return await this.customGroupMembersService.assignCustomGroupMembers(customGroupMemberDto);
  }

  async getCustomGroupUnassignedMembers(customGroupId: string) {
    return await this.customGroupMembersService.getCustomGroupMembers(customGroupId, true);
  }

  async getCustomGroupUnassignedMembersDropDown(customGroupId: string, isRankFile: boolean) {
    const unassignedMembers = (await this.customGroupMembersService.getCustomGroupMembers(customGroupId, true, isRankFile)) as {
      employeeId: string;
      fullName: string;
      positionTitle: string;
      assignment: string;
    }[];

    const dropdown = await Promise.all(
      unassignedMembers.map(async (unassignedMember) => {
        const { fullName, ...rest } = unassignedMember;
        return { label: fullName, value: rest };
      })
    );
    return dropdown;
  }

  async getCustomGroupAssignedMembers(customGroupId: string) {
    return await this.customGroupMembersService.getCustomGroupMembers(customGroupId, false);
  }

  async assignCustomGroupMembers(customGroupMembersDto: CreateCustomGroupMembersDto) {
    return await this.customGroupMembersService.assignCustomGroupMembers(customGroupMembersDto);
  }

  async updateCustomGroup(customGroupsDto: UpdateCustomGroupsDto) {
    const { id, ...rest } = customGroupsDto;
    const updateResult = await this.crud().update({
      dto: rest,
      updateBy: { id },
      onError: () => new InternalServerErrorException(),
    });

    if (updateResult.affected > 0) return customGroupsDto;
  }

  async deleteCustomGroup(id: string) {
    const customGroup = await this.crud().findOneOrNull({ find: { where: { id } } });
    const employeeSchedule = await this.rawQuery(`UPDATE employee_schedule SET custom_group_id_fk = null WHERE custom_group_id_fk = ?`, [id]);
    const deleteCustomGroupMembersResult = await this.customGroupMembersService
      .crud()
      .delete({ deleteBy: { customGroupId: { id } }, softDelete: false });
    const deleteCustomGroup = await this.crud().delete({ deleteBy: { id }, softDelete: false });
    if (deleteCustomGroup.affected > 0) return customGroup;
  }

  async getCustomGroupDetails(customGroupId: string, scheduleId?: string, dateFrom?: Date, dateTo?: Date) {
    const customGroupDetails = await this.crudService.findOneOrNull({ find: { where: { id: customGroupId } } });
    try {
      let members = [];

      if (typeof scheduleId !== 'undefined' && typeof dateFrom !== 'undefined' && typeof dateTo !== 'undefined') {
        members = (await this.customGroupMembersService.getCustomGroupMembersDetails(scheduleId, dateFrom, dateTo, customGroupId)) as {
          employeeId: string;
          companyId: string;
          fullName: string;
          positionTitle: string;
          assignment: string;
        }[];
      } else {
        members = (await this.getCustomGroupAssignedMembers(customGroupId)) as {
          employeeId: string;
          companyId: string;
          fullName: string;
          positionTitle: string;
          assignment: string;
        }[];
      }
      const membersWithRestdays = await Promise.all(
        members.map(async (member) => {
          const restDays = (await this.rawQuery(
            `
            SELECT rest_day restDay, date_from dateFrom
            FROM employee_rest_days emrs 
            INNER JOIN employee_rest_day emr ON emr.employee_rest_day_id = emrs.employee_rest_day_id_fk
            WHERE emr.employee_id_fk = ? 
            AND date_from = ? AND date_to = ? GROUP BY dateFrom, restDay ORDER BY date_from ASC,rest_day ASC;
            `,
            [member.employeeId, dateFrom, dateTo]
          )) as {
            restDay: string;
          }[];
          const modifiedRestdays = await Promise.all(
            restDays.map(async (restDay) => {
              return parseInt(restDay.restDay);
            })
          );
          return { ...member, restDays: modifiedRestdays };
        })
      );
      return { customGroupDetails, members: membersWithRestdays };
    } catch {
      return { customGroupDetails, members: [] };
    }
  }

  async getAllScheduleSheet(scheduleBase: ScheduleBase, user?: ScheduleSheetUser) {
    return await this.scheduleSheetService.getAllScheduleSheet(scheduleBase, user);
  }

  /**
   * Month view for printing. Required: schedules (any base). Optional: custom groups, natures of appointment.
   * Employees (permanent, casual, job order) whose schedule on at least one day of the month is one of the selected
   * schedules, active on the 1st. With groups: only members of those groups or anyone scheduled through their sheets
   * that month. Each day uses the same rule as the DTR: schedules with rest days (or added for specific dates) cover
   * the day; the shortest range wins, then the most recently added.
   */
  async getMonthlySchedule(
    year: number,
    month: number,
    scheduleIds: string[],
    customGroupIds: string[] = [],
    natures: string[] = [],
    period: 'whole' | 'first' | 'second' = 'whole'
  ) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || year < 2000 || year > 2100)
      throw new BadRequestException('Please select a valid month and year.');
    if (!scheduleIds.length) throw new BadRequestException('Please select at least one schedule.');

    const hrms = process.env.HRMS_DB_NAME;
    const start = dayjs(`${year}-${String(month).padStart(2, '0')}-01`);
    // period: whole month, 1st half (1-15) or 2nd half (16-last day); the rest of the method uses this range
    const firstDay = period === 'second' ? 16 : 1;
    const lastDay = period === 'first' ? 15 : start.daysInMonth();
    const monthStart = start.date(firstDay).format('YYYY-MM-DD');
    const monthEnd = start.date(lastDay).format('YYYY-MM-DD');
    const days = Array.from({ length: lastDay - firstDay + 1 }, (_, i) => {
      const d = start.date(firstDay + i);
      return { date: d.format('YYYY-MM-DD'), day: d.date(), weekday: d.format('ddd') };
    });

    const selectedSchedules = (await this.rawQuery(`SELECT schedule_id scheduleId, name scheduleName FROM schedule WHERE schedule_id IN (?) ORDER BY name;`, [
      scheduleIds,
    ])) as { scheduleId: string; scheduleName: string }[];
    const customGroups = customGroupIds.length
      ? ((await this.rawQuery(`SELECT custom_group_id id, name FROM custom_groups WHERE custom_group_id IN (?) ORDER BY name;`, [customGroupIds])) as {
          id: string;
          name: string;
        }[])
      : [];
    const holidays = (await this.rawQuery(
      `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') date, name, type FROM holidays
        WHERE deleted_at IS NULL AND holiday_date BETWEEN ? AND ? ORDER BY holiday_date;`,
      [monthStart, monthEnd]
    )) as { date: string; name: string; type: string }[];
    const empty = { year, month, period, days, holidays, selectedSchedules, customGroups, natures, schedules: [], employees: [] };

    // candidates: anyone with one of the selected schedules in the month (the day rule is applied below)
    let ids = (
      (await this.rawQuery(
        `SELECT DISTINCT employee_id_fk employeeId FROM employee_schedule
          WHERE schedule_id_fk IN (?) AND DATE(date_from) <= ? AND DATE(date_to) >= ?;`,
        [scheduleIds, monthEnd, monthStart]
      )) as { employeeId: string }[]
    ).map((r) => r.employeeId);
    if (customGroupIds.length && ids.length) {
      const inGroups = new Set(
        (
          (await this.rawQuery(
            `SELECT employee_id_fk employeeId FROM custom_group_members WHERE custom_group_id_fk IN (?)
             UNION
             SELECT employee_id_fk FROM employee_schedule
              WHERE custom_group_id_fk IN (?) AND DATE(date_from) <= ? AND DATE(date_to) >= ?;`,
            [customGroupIds, customGroupIds, monthEnd, monthStart]
          )) as { employeeId: string }[]
        ).map((r) => r.employeeId)
      );
      ids = ids.filter((id) => inGroups.has(id));
    }
    if (ids.length === 0) return empty;

    // active on the 1st (separated before the month are left out); optional nature of appointment filter
    const employees = (await this.rawQuery(
      `SELECT emp._id employeeId, emp.company_id companyId, ${hrms}get_employee_fullname2(emp._id) fullName,
              pp.position_title positionTitle, pp.nature_of_appointment natureOfAppointment
         FROM ${hrms}employees emp
        INNER JOIN ${hrms}plantilla_positions pp ON pp.employee_id_fk = emp._id
        WHERE emp._id IN (?) AND ${hrms}is_active_employee(emp._id, ?) = 1
          ${natures.length ? 'AND pp.nature_of_appointment IN (?)' : ''}
        ORDER BY ${hrms}get_employee_fullname2(emp._id) ASC;`,
      natures.length ? [ids, monthStart, natures] : [ids, monthStart]
    )) as { employeeId: string; companyId: string; fullName: string; positionTitle: string; natureOfAppointment: string }[];
    if (employees.length === 0) return empty;

    const ranges = (await this.rawQuery(
      `SELECT es.employee_id_fk employeeId, s.schedule_id scheduleId, s.name scheduleName, s.schedule_base scheduleBase,
              TIME_FORMAT(s.time_in, '%H:%i') timeIn, TIME_FORMAT(s.time_out, '%H:%i') timeOut, s.shift shift,
              DATE_FORMAT(es.date_from, '%Y-%m-%d') dateFrom, DATE_FORMAT(es.date_to, '%Y-%m-%d') dateTo,
              DATEDIFF(es.date_to, es.date_from) duration, es.created_at createdAt, es.custom_group_id_fk sheetGroupId,
              GROUP_CONCAT(DISTINCT emrs.rest_day) restDays
         FROM employee_schedule es
        INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk
         LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk
              AND emr.date_from = DATE(es.date_from) AND emr.date_to <=> DATE(es.date_to)
              AND emr.created_at = (SELECT MAX(x.created_at) FROM employee_rest_day x
                                     WHERE x.employee_id_fk = emr.employee_id_fk AND x.date_from = emr.date_from AND x.date_to <=> emr.date_to)
         LEFT JOIN employee_rest_days emrs ON emrs.employee_rest_day_id_fk = emr.employee_rest_day_id
        WHERE es.employee_id_fk IN (?) AND DATE(es.date_from) <= ? AND DATE(es.date_to) >= ?
        GROUP BY es.employee_schedule_id, s.schedule_id, es.created_at, es.date_from, es.date_to
       HAVING restDays IS NOT NULL OR DATE(es.date_from) = DATE(es.date_to);`,
      [employees.map((e) => e.employeeId), monthEnd, monthStart]
    )) as {
      employeeId: string;
      scheduleId: string;
      scheduleName: string;
      scheduleBase: string;
      timeIn: string;
      timeOut: string;
      shift: string;
      dateFrom: string;
      dateTo: string;
      duration: number;
      createdAt: Date;
      sheetGroupId: string | null;
      restDays: string | null;
    }[];

    // same order as the DTR: shortest range, latest added, latest start
    ranges.sort(
      (a, b) =>
        Number(a.duration) - Number(b.duration) ||
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
        b.dateFrom.localeCompare(a.dateFrom)
    );

    // selected schedules get the first codes (S1, S2, ... in name order), others follow as they appear
    const schedules = new Map<string, { scheduleId: string; code: string; scheduleName: string; scheduleBase: string; timeIn: string; timeOut: string; shift: string; isSelected: boolean }>();
    const register = (r: (typeof ranges)[number]) => {
      if (!schedules.has(r.scheduleId))
        schedules.set(r.scheduleId, {
          scheduleId: r.scheduleId,
          code: `S${schedules.size + 1}`,
          scheduleName: r.scheduleName,
          scheduleBase: r.scheduleBase,
          timeIn: r.timeIn,
          timeOut: r.timeOut,
          shift: r.shift,
          isSelected: scheduleIds.includes(r.scheduleId),
        });
      return schedules.get(r.scheduleId).code;
    };
    for (const sel of selectedSchedules) {
      const r = ranges.find((x) => x.scheduleId === sel.scheduleId);
      if (r) register(r);
    }

    const rows = employees
      .map((employee) => {
        const own = ranges.filter((r) => r.employeeId === employee.employeeId);
        let hasSelected = false;
        const cells = days.map(({ date }) => {
          const r = own.find((x) => x.dateFrom <= date && date <= x.dateTo);
          if (!r) return { date, code: null, isRestDay: false, isChanged: false };
          if (scheduleIds.includes(r.scheduleId)) hasSelected = true;
          // changed for the employee alone (not through a scheduling sheet)
          const isChanged = !r.sheetGroupId;
          const restDays = r.restDays ? r.restDays.split(',').map((d) => Number(d)) : [];
          if (restDays.includes(dayjs(date).day())) return { date, code: 'RD', isRestDay: true, isChanged, scheduleId: r.scheduleId };
          return { date, code: register(r), isRestDay: false, isChanged, scheduleId: r.scheduleId };
        });
        return { ...employee, hasSelected, days: cells };
      })
      // keep only employees whose schedule on at least one day is a selected one
      .filter((e) => e.hasSelected)
      .map(({ hasSelected, ...e }) => e);

    // codes only for schedules that appear in the kept rows, renumbered S1, S2, ... without gaps
    const used = new Set(rows.flatMap((e) => e.days.map((d) => d.code)));
    const kept = [...schedules.values()].filter((sc) => used.has(sc.code));
    const recode = new Map(kept.map((sc, i) => [sc.code, `S${i + 1}`]));
    return {
      ...empty,
      schedules: kept.map((sc) => ({ ...sc, code: recode.get(sc.code) })),
      employees: rows.map((e) => ({ ...e, days: e.days.map((d) => (recode.has(d.code) ? { ...d, code: recode.get(d.code) } : d)) })),
    };
  }
}
