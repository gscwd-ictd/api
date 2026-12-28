import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { Schedule, CreateScheduleDto, UpdateScheduleDto } from '@gscwd-api/models';
import { ScheduleBase } from '@gscwd-api/utils';
import { HttpException, HttpStatus, Injectable, InternalServerErrorException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GroupScheduleType } from '../../schedule-sheet/misc/schedule-sheet.types';
import dayjs = require('dayjs');

@Injectable()
export class ScheduleService extends CrudHelper<Schedule> {
  constructor(private readonly crudService: CrudService<Schedule>, private readonly dataSource: DataSource) {
    super(crudService);
  }

  async addSchedule(scheduleServiceDto: CreateScheduleDto) {
    return await this.crud().create({ dto: scheduleServiceDto, onError: () => new InternalServerErrorException() });
  }

  async getScheduleById(id: string) {
    // includes deleted schedules: old DTRs and scheduling sheets still show them
    return await this.crud().findOne({ find: { where: { id }, withDeleted: true } });
  }

  async getSchedulesDropDown() {
    const schedules = await this.rawQuery<ScheduleBase, Schedule[]>(
      `
    SELECT 
      schedule_id id, 
      name, 
      schedule_type scheduleType, 
      time_in timeIn, 
      time_out timeOut, 
      lunch_in lunchIn, 
      lunch_out lunchOut, 
      schedule_base scheduleBase,
      shift 
    FROM schedule WHERE deleted_at IS NULL ORDER BY name ASC;
    `
    );

    const schedulesDropDown = await Promise.all(
      schedules.map(async (schedule) => {
        const { name, createdAt, deletedAt, updatedAt, ...rest } = schedule;
        return { label: name, value: { name, ...rest } };
      })
    );

    return schedulesDropDown;
  }

  /** schedules to pick from (deleted ones left out); includeDeleted for the Schedules page "Show deleted" */
  async getSchedules(scheduleBase: ScheduleBase | null, includeDeleted = false) {
    const deleted = includeDeleted ? '' : 'deleted_at IS NULL';
    let schedules;

    if (!scheduleBase) {
      schedules = (await this.rawQuery<ScheduleBase, Schedule[]>(
        `
      SELECT 
        schedule_id id, 
        name, 
        schedule_type scheduleType, 
        time_in timeIn, 
        time_out timeOut, 
        lunch_in lunchIn, 
        lunch_out lunchOut, 
        schedule_base scheduleBase,
        shift,
        is_with_lunch withLunch,
        DATE_FORMAT(deleted_at, '%Y-%m-%d %H:%i') deletedAt
      FROM schedule ${deleted ? 'WHERE ' + deleted : ''} ORDER BY name ASC;
      `
      )) as Schedule[];
    } else {
      schedules = (await this.rawQuery<ScheduleBase, Schedule[]>(
        `
      SELECT 
        schedule_id id, 
        name, 
        schedule_type scheduleType, 
        time_in timeIn, 
        time_out timeOut, 
        lunch_in lunchIn, 
        lunch_out lunchOut, 
        schedule_base scheduleBase,
        shift,
        is_with_lunch withLunch,
        DATE_FORMAT(deleted_at, '%Y-%m-%d %H:%i') deletedAt
      FROM schedule WHERE schedule_base = ? ${deleted ? 'AND ' + deleted : ''} ORDER BY name ASC;
      `,
        [scheduleBase]
      )) as Schedule[];
    }

    return schedules;
  }

  /**
   * Soft delete: the schedule stays for past DTRs, employee schedule history, scheduling sheets and reports, and is
   * hidden from the lists to pick from. Refused while an employee has it today or later (reassign them first).
   */
  async deleteSchedule(scheduleId: string) {
    const inUse = (await this.rawQuery(
      `SELECT COUNT(DISTINCT employee_id_fk) employees FROM employee_schedule
        WHERE schedule_id_fk = ? AND DATE(IFNULL(date_to, date_from)) >= CURDATE();`,
      [scheduleId]
    )) as { employees: number }[];
    const employees = Number(inUse[0]?.employees ?? 0);
    if (employees > 0)
      throw new HttpException(
        `This schedule is assigned to ${employees} employee(s) for today or later dates. Assign them another schedule first.`,
        HttpStatus.METHOD_NOT_ALLOWED
      );
    const result = (await this.rawQuery(`UPDATE schedule SET deleted_at = NOW(6) WHERE schedule_id = ? AND deleted_at IS NULL;`, [
      scheduleId,
    ])) as { affectedRows?: number };
    if (!result?.affectedRows) throw new HttpException('Schedule not found or already deleted.', HttpStatus.NOT_FOUND);
    return { deleted: scheduleId };
  }

  /** undo a soft delete */
  async restoreSchedule(scheduleId: string) {
    const result = (await this.rawQuery(`UPDATE schedule SET deleted_at = NULL WHERE schedule_id = ? AND deleted_at IS NOT NULL;`, [
      scheduleId,
    ])) as { affectedRows?: number };
    if (!result?.affectedRows) throw new HttpException('Schedule not found or not deleted.', HttpStatus.NOT_FOUND);
    return { restored: scheduleId };
  }

  async updateSchedule(updateScheduleDto: UpdateScheduleDto) {
    const { id, ...rest } = updateScheduleDto;

    const updateSchedule = await this.crud().update({ dto: rest, updateBy: { id }, onError: () => new InternalServerErrorException() });
    if (updateSchedule.affected > 0) return updateScheduleDto;
  }

  async deleteGroupSchedule(groupSchedule: GroupScheduleType) {
    const { customGroupId, dateFrom, dateTo, scheduleId } = groupSchedule;
    //2. delete employees from custom group where scheduleId,dateFrom,dateTo

    const employeeIds = (await this.rawQuery(
      `SELECT DISTINCT es.employee_id_fk employeeId 
      FROM employee_schedule es 
     INNER JOIN custom_groups cg ON cg.custom_group_id = es.custom_group_id_fk
     WHERE date_from=? AND date_to=? AND schedule_id_fk=? AND es.custom_group_id_fk = ?`,
      [dateFrom, dateTo, scheduleId, customGroupId]
    )) as { employeeId: string }[];

    if (employeeIds.length === 0 || typeof employeeIds === 'undefined') {
      throw new HttpException('There are no employees in this schedule.', 404);
    }

    const employeeIdsArray = (await Promise.all(
      employeeIds.map(async (employeeId) => {
        return employeeId.employeeId;
      })
    )) as string[];
    const deleteEmployeeCustomGroupResult = (await this.rawQuery(
      `DELETE FROM employee_schedule WHERE employee_id_fk IN (?) AND date_format(date_from, '%Y-%m-%d') = ? and date_format(date_to, '%Y-%m-%d') = ? AND schedule_id_fk = ? AND custom_group_id_fk = ?;`,
      [employeeIdsArray, dateFrom, dateTo, scheduleId, customGroupId]
    )) as { affectedRows: number };

    const { countRestDays } = (
      await this.rawQuery(
        `SELECT COUNT(*) countRestDays FROM employee_rest_day WHERE employee_id_fk IN (?) AND date_format(date_from, '%Y-%m-%d')=? AND date_format(date_to, '%Y-%m-%d') = ?;`,
        [employeeIdsArray, dateFrom, dateTo]
      )
    )[0];

    //delete rest day/rest days
    if (parseInt(countRestDays) > 0) {
      await this.rawQuery(
        `DELETE FROM employee_rest_days WHERE employee_rest_day_id_fk IN (SELECT employee_rest_day_id FROM employee_rest_day WHERE employee_id_fk IN (?) 
       AND date_from=? AND date_to = ?
      );`,
        [employeeIdsArray, dateFrom, dateTo]
      );

      await this.rawQuery(`DELETE FROM employee_rest_day WHERE employee_id_fk IN (?) AND date_from=? AND date_to = ?;`, [
        employeeIdsArray,
        dateFrom,
        dateTo,
      ]);
    }

    if (deleteEmployeeCustomGroupResult.affectedRows > 0) return groupSchedule;
    else throw new InternalServerErrorException();
  }

  async hasDtrByScheduleId(scheduleId: string) {
    const hasDtr = (
      await this.rawQuery(`SELECT IF(count(dtr.schedule_id_fk) > 0, true, false) hasDtr FROM daily_time_record dtr WHERE dtr.schedule_id_fk = ?;`, [
        scheduleId,
      ])
    )[0].hasDtr;

    if (hasDtr === '0') return false;
    return true;
  }

  async hasEmployeeScheduleByScheduleId(scheduleId: string) {
    const hasEmployeeSchedule = (
      await this.rawQuery(`SELECT IF(count(schedule_id_fk)>0, true, false) hasEmployeeSchedule FROM employee_schedule WHERE schedule_id_fk = ?;`, [
        scheduleId,
      ])
    )[0].hasEmployeeSchedule;
    if (hasEmployeeSchedule === '0') return false;
  }
}
