import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { MicroserviceClient } from '@gscwd-api/microservices';
import { EmployeeSchedule, CreateEmployeeScheduleDto, CreateEmployeeScheduleByGroupDto, DeleteEmployeeScheduleDto } from '@gscwd-api/models';
import { EmployeeDetails, EmployeeScheduleType, ScheduleType } from '@gscwd-api/utils';
import { Injectable, InternalServerErrorException, NotFoundException, HttpException, HttpStatus } from '@nestjs/common';
import dayjs = require('dayjs');
import { checkActualYear } from '../../../../../utils/actual-year.util';
import { DataSource, EntityManager } from 'typeorm';
import { CustomGroupMembersService } from '../../../../custom-groups/components/custom-group-members/core/custom-group-members.service';
import { EmployeeRestDaysService } from '../components/employee-rest-day/components/employee-rest-days/core/employee-rest-days.service';
import { EmployeeRestDayService } from '../components/employee-rest-day/core/employee-rest-day.service';

@Injectable()
export class EmployeeScheduleService extends CrudHelper<EmployeeSchedule> {
  constructor(
    private readonly crudService: CrudService<EmployeeSchedule>,
    private readonly employeeRestDayService: EmployeeRestDayService,
    private readonly employeeRestDaysService: EmployeeRestDaysService,
    private readonly client: MicroserviceClient,
    private readonly customGroupMembersService: CustomGroupMembersService,
    private readonly dataSource: DataSource
  ) {
    super(crudService);
  }

  /**
   * Removes the employee's schedule(s) with exactly this date range together with ALL their rest-day rows
   * (employee_rest_day + employee_rest_days). Leftover rest days of a removed schedule were merged into the rest
   * days of a later schedule with the same range (wrong rest days on the DTR).
   */
  private async removeScheduleRange(employeeId: string, dateFrom: Date | string, dateTo: Date | string | null, entityManager?: EntityManager) {
    const run = (sql: string, params: unknown[]) => (entityManager ? entityManager.query(sql, params) : this.rawQuery(sql, params));
    const from = dayjs(dateFrom).format('YYYY-MM-DD');
    const to = dateTo ? dayjs(dateTo).format('YYYY-MM-DD') : null;
    await run(
      `DELETE FROM employee_rest_days WHERE employee_rest_day_id_fk IN (
         SELECT id FROM (SELECT employee_rest_day_id id FROM employee_rest_day
          WHERE employee_id_fk = ? AND DATE(date_from) = ? AND DATE(date_to) <=> ?) x)`,
      [employeeId, from, to]
    );
    await run(`DELETE FROM employee_rest_day WHERE employee_id_fk = ? AND DATE(date_from) = ? AND DATE(date_to) <=> ?`, [employeeId, from, to]);
    return await run(`DELETE FROM employee_schedule WHERE employee_id_fk = ? AND DATE(date_from) = ? AND DATE(date_to) <=> ?`, [employeeId, from, to]);
  }

  async addEmployeeSchedule(employeeScheduleDto: CreateEmployeeScheduleDto, createdBy?: string | null) {
    const { restDays, dtrDates, employeeId, ...restOfEmployeeSchedules } = employeeScheduleDto;
    // schedule dates must be in an actual year (typos like 0204-07-01 broke the face scan lookups)
    const scheduleDates = Array.isArray(dtrDates)
      ? dtrDates.map((d) => ['Schedule date', d])
      : [
          ['Schedule date from', (dtrDates as { dateFrom?: Date })?.dateFrom ?? (employeeScheduleDto as { dateFrom?: Date }).dateFrom],
          ['Schedule date to', (dtrDates as { dateTo?: Date })?.dateTo ?? (employeeScheduleDto as { dateTo?: Date }).dateTo],
        ];
    for (const [label, value] of scheduleDates) {
      const scheduleDateError = checkActualYear(label as string, value);
      if (scheduleDateError) throw new HttpException(scheduleDateError, HttpStatus.BAD_REQUEST);
    }
    // a date-range schedule needs rest days; a schedule for specific dates (date picker) does not
    if (!Array.isArray(dtrDates) && (!Array.isArray(restDays) || restDays.length === 0))
      throw new HttpException('Please select the rest days for a schedule with a date range.', HttpStatus.BAD_REQUEST);
    //#region 1. Create Employee Schedule
    const result = await this.dataSource.transaction(async (entityManager) => {
      let employeeSchedule: EmployeeSchedule;
      if (!Array.isArray(dtrDates)) {
        const { dateFrom, dateTo } = dtrDates as { dateFrom: Date; dateTo: Date };
        // the same date range again replaces the old schedule and its rest days (no duplicates)
        await this.removeScheduleRange(employeeId, dateFrom, dateTo, entityManager);
        employeeSchedule = await this.crud()
          .transact<EmployeeSchedule>(entityManager)
          .create({
            dto: {
              ...restOfEmployeeSchedules,
              dateFrom,
              dateTo,
              employeeId,
              createdBy: createdBy ?? null,
            },
          });
        //#region 2. Set Rest Days
        const employeeRestDay = await this.employeeRestDayService.addEmployeeRestDayTransaction(
          {
            employeeId,
            dateFrom,
            dateTo,
            restDays,
          },
          entityManager
        );
        //#endregion 2. Set Rest Days
        return { ...employeeSchedule, employeeRestDay };
      } else {
        const arrayOfSchedulesAndRestDays = await Promise.all(
          dtrDates.map(async (dtrDate) => {
            await this.removeScheduleRange(employeeId, dtrDate, dtrDate, entityManager);
            employeeSchedule = await this.crud()
              .transact<EmployeeSchedule>(entityManager)
              .create({
                dto: { ...restOfEmployeeSchedules, dateFrom: dtrDate, dateTo: dtrDate, employeeId, createdBy: createdBy ?? null },
              });

            //#region 2. Set Rest Days
            const employeeRestDay = await this.employeeRestDayService.addEmployeeRestDayTransaction(
              {
                employeeId,
                dateFrom: dayjs(dtrDate).toDate(),
                dateTo: dayjs(dtrDate).toDate(),
                restDays,
              },
              entityManager
            );
            //#endregion 2. Set Rest Days
            return { ...employeeSchedule, employeeRestDay };
          })
        );
        return arrayOfSchedulesAndRestDays;
      }
      //#endregion 1. Create Employee Schedule
    });
    return result;
  }

  async addEmployeeScheduleByGroup(employeeScheduleByGroupDto: CreateEmployeeScheduleByGroupDto, createdBy?: string | null) {
    const { dtrDates, scheduleId, customGroupId, employees } = employeeScheduleByGroupDto;
    const employeeSchedules = await Promise.all(
      employees.map(async (employee) => {
        return await this.addEmployeeSchedule({
          dtrDates,
          scheduleId,
          customGroupId,
          employeeId: employee.employeeId,
          restDays: employee.restDays,
        }, createdBy);
      })
    );
    return employeeSchedules;
  }

  async getEmployeeDetailsByCompanyId(companyId: string) {
    const employeeDetails = (await this.client.call({
      action: 'send',
      payload: companyId,
      pattern: 'get_employee_details_by_company_id',
      onError: (error) => new NotFoundException(error),
    })) as EmployeeDetails;

    return employeeDetails;
  }

  async getAllEmployeeSchedules(employeeId: string) {
    try {
      const schedule = await this.rawQuery<string, EmployeeScheduleType[]>(
        `
      SELECT DISTINCT 
          s.schedule_id id,
          es.date_from esDateFrom,
          es.date_to esDateTo,
          s.name scheduleName, 
          s.schedule_type scheduleType, 
          s.time_in timeIn,
          s.lunch_out lunchOut,
          s.lunch_in lunchIn, 
          s.time_out timeOut, 
          s.shift shift,
          s.schedule_base scheduleBase,
          DATE_FORMAT(es.date_from,'%Y-%m-%d') dateFrom,
          DATE_FORMAT(es.date_to,'%Y-%m-%d') dateTo,
          CONCAT(DATE_FORMAT(es.date_from,'%Y-%m-%d'),'-',DATE_FORMAT(es.date_to,'%Y-%m-%d')) scheduleRange,
          GROUP_CONCAT(emrs.rest_day SEPARATOR ', ') restDaysNumbers,
          GROUP_CONCAT(get_weekday((emrs.rest_day - 1)) SEPARATOR ', ') restDaysNames,
          datediff(es.date_to, es.date_from) duration
      FROM employee_schedule es 
      INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk 
      LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk
           AND emr.date_from = DATE(es.date_from) AND emr.date_to <=> DATE(es.date_to)
           AND emr.created_at = (SELECT MAX(x.created_at) FROM employee_rest_day x
                                  WHERE x.employee_id_fk = emr.employee_id_fk AND x.date_from = emr.date_from AND x.date_to <=> emr.date_to)
      LEFT JOIN employee_rest_days emrs ON emrs.employee_rest_day_id_fk = emr.employee_rest_day_id
      WHERE es.employee_id_fk = ? AND es.date_from IS NOT NULL
      GROUP BY s.schedule_id, es.employee_schedule_id, es.created_at, es.date_from, es.date_to
      ORDER BY DATE_FORMAT(es.date_from,'%Y-%m-%d') DESC, duration ASC;`,
        [employeeId]
      );

      const convertedSchedule = await Promise.all(
        schedule.map(async (scheduleItem) => {
          const { restDaysNumbers, duration, ...rest } = scheduleItem;
          const _restDays = restDaysNumbers ? restDaysNumbers.split(',') : []; // specific dates: no rest days
          const convertedRestDays = await Promise.all(
            _restDays.map(async (_restDay) => {
              return parseInt(_restDay);
            })
          );
          return { restDays: convertedRestDays, ...rest };
        })
      );
      return convertedSchedule;
    } catch (err) {
      throw new InternalServerErrorException(err);
    }
  }

  async getEmployeeScheduleByDtrDate(employeeId: string, dtrDate: Date) {
    const currDate = dayjs(dtrDate);
    const currDateString = currDate.toDate().getFullYear() + '-' + (currDate.toDate().getMonth() + 1).toString() + '-' + currDate.toDate().getDate();

    const employeeName = (await this.client.call<string, string, { fullName: string }>({
      action: 'send',
      payload: employeeId,
      pattern: 'get_employee_name',
      onError: (error) => new NotFoundException(error),
    })) as { fullName: string };

    try {
      const schedule = (
        await this.rawQuery<string, EmployeeScheduleType>(
          `
           select a.* from (SELECT DISTINCT 
                s.schedule_id id,
                es.date_from esDateFrom,
                es.date_to esDateTo,
                s.name scheduleName, 
                s.schedule_type scheduleType, 
                s.time_in timeIn,
                s.lunch_out lunchOut,
                s.lunch_in lunchIn, 
                s.time_out timeOut, 
                s.shift shift,
                s.schedule_base scheduleBase,
                IF(s.is_with_lunch = 1,'true','false') withLunch,
                DATE_FORMAT(es.date_from,'%Y-%m-%d') dateFrom,
                DATE_FORMAT(es.date_to,'%Y-%m-%d') dateTo,
                concat(DATE_FORMAT(es.date_from,'%Y-%m-%d'),'-',DATE_FORMAT(es.date_to,'%Y-%m-%d')) scheduleRange,
                GROUP_CONCAT(emrs.rest_day SEPARATOR ', ') restDaysNumbers,
                GROUP_CONCAT(get_weekday((emrs.rest_day - 1)) SEPARATOR ', ') restDaysNames,
                datediff(es.date_to, es.date_from) duration,
                es.created_at esCreatedAt
            FROM employee_schedule es 
            INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk 
            -- rest days of the same range (only the latest, if the range was added more than once)
            LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk
                 AND emr.date_from = DATE(es.date_from) AND emr.date_to <=> DATE(es.date_to)
                 AND emr.created_at = (SELECT MAX(x.created_at) FROM employee_rest_day x
                                        WHERE x.employee_id_fk = emr.employee_id_fk AND x.date_from = emr.date_from AND x.date_to <=> emr.date_to)
            LEFT JOIN employee_rest_days emrs ON emrs.employee_rest_day_id_fk = emr.employee_rest_day_id 
            WHERE es.employee_id_fk = ? AND ( ? BETWEEN DATE(es.date_from) AND DATE(es.date_to) )
            -- a date-range schedule needs rest days; a schedule for specific dates (date picker) does not
            AND (emrs.rest_day IS NOT NULL OR DATE(es.date_from) = DATE(es.date_to))
            GROUP BY s.schedule_id, es.employee_schedule_id, es.created_at, es.date_from, es.date_to
            ) a
            -- overlapping schedules: the most specific (shortest range) wins, then the most recently added
            ORDER BY a.duration ASC, a.esCreatedAt DESC, a.esDateFrom DESC LIMIT 1;`,
          [employeeId, currDateString]
        )
      )[0];
      const { withLunch, esCreatedAt, ...restSchedule } = schedule as typeof schedule & { esCreatedAt?: Date };
      return { employeeName: employeeName.fullName, schedule: { withLunch: withLunch === 'true' ? true : false, ...restSchedule } };
    } catch (error) {
      return { employeeName: employeeName.fullName, schedule: { restDaysNumbers: '' } };
    }
  }

  async getEmployeeScheduleByDtrDateForLeaveAddback(employeeId: string, dtrDate: Date) {
    const currDate = dayjs(dtrDate);
    const currDateString = currDate.toDate().getFullYear() + '-' + (currDate.toDate().getMonth() + 1).toString() + '-' + currDate.toDate().getDate();

    const employeeName = (await this.client.call<string, string, { fullName: string }>({
      action: 'send',
      payload: employeeId,
      pattern: 'get_employee_name',
      onError: (error) => new NotFoundException(error),
    })) as { fullName: string };

    try {
      const schedule = (
        await this.rawQuery<string, EmployeeScheduleType>(
          `
           select a.* from (SELECT DISTINCT 
                s.schedule_id id,
                es.date_from esDateFrom,
                es.date_to esDateTo,
                es.created_at esCreatedAt,
                emr.created_at emrCreatedAt,
                s.name scheduleName, 
                s.schedule_type scheduleType, 
                s.time_in timeIn,
                s.lunch_out lunchOut,
                s.lunch_in lunchIn, 
                s.time_out timeOut, 
                s.shift shift,
                s.schedule_base scheduleBase,
                IF(s.is_with_lunch = 1,'true','false') withLunch,
                DATE_FORMAT(emr.date_from,'%Y-%m-%d') dateFrom,
                DATE_FORMAT(emr.date_to,'%Y-%m-%d') dateTo,
                concat(DATE_FORMAT(emr.date_from,'%Y-%m-%d'),'-',DATE_FORMAT(emr.date_to,'%Y-%m-%d')) scheduleRange,
                GROUP_CONCAT(emrs.rest_day SEPARATOR ', ') restDaysNumbers,
                GROUP_CONCAT(get_weekday((emrs.rest_day - 1)) SEPARATOR ', ') restDaysNames,
                datediff(emr.date_to, emr.date_from) duration  
            FROM employee_schedule es 
            INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk 
            LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk 
            INNER JOIN employee_rest_days emrs ON emr.employee_rest_day_id = emrs.employee_rest_day_id_fk 
            WHERE emr.employee_id_fk = ? AND ( ? BETWEEN emr.date_from AND emr.date_to ) AND ( ? BETWEEN es.date_from AND es.date_to ) 
            AND emr.date_from = es.date_from AND emr.date_to = es.date_to
            GROUP BY s.schedule_id, es.created_at, emr.created_at, dateFrom, dateTo, scheduleRange, es.date_from, es.date_to, duration 
            ORDER BY es.created_at DESC, emr.created_at DESC, duration ASC) a 
            ORDER BY a.esCreatedAt DESC, a.emrCreatedAt DESC, a.duration ASC limit 1;`,
          [employeeId, currDateString, currDateString]
        )
      )[0];
      const { withLunch, esCreatedAt, emrCreatedAt, ...restSchedule } = schedule;
      return { employeeName: employeeName.fullName, schedule: { withLunch: withLunch === 'true' ? true : false, ...restSchedule } };
    } catch (error) {
      return { employeeName: employeeName.fullName, schedule: { restDaysNumbers: '' } };
    }
  }

  async getEmployeeScheduleByScheduleId(employeeId: string, scheduleId: string, dtrDate: Date) {
    try {
      const currDate = dayjs(dtrDate).toDate();

      const currDateString = currDate.getFullYear() + '-' + (currDate.getMonth() + 1).toString() + '-' + currDate.getDate();

      const employeeName = (await this.client.call<string, string, { fullName: string }>({
        action: 'send',
        payload: employeeId,
        pattern: 'get_employee_name',
        onError: (error) => new NotFoundException(error),
      })) as { fullName: string };

      const schedule = (
        await this.rawQuery<string, EmployeeScheduleType>(
          `
    SELECT DISTINCT 
        es.created_at createdAt,
        es.date_from esDateFrom,
        es.date_to esDateTo,
        s.schedule_id id,
        s.name scheduleName, 
        s.schedule_type scheduleType, 
        s.time_in timeIn,
        s.lunch_out lunchOut,
        s.lunch_in lunchIn, 
        s.time_out timeOut, 
        s.shift shift,
        s.schedule_base scheduleBase,
        s.is_with_lunch withLunch,
        DATE_FORMAT(emr.date_from,'%Y-%m-%d') dateFrom,
        DATE_FORMAT(emr.date_to,'%Y-%m-%d') dateTo,
        concat(DATE_FORMAT(emr.date_from,'%Y-%m-%d'),'-',DATE_FORMAT(emr.date_to,'%Y-%m-%d')) scheduleRange,
        GROUP_CONCAT(emrs.rest_day SEPARATOR ', ') restDaysNumbers,
        GROUP_CONCAT(get_weekday((emrs.rest_day - 1)) SEPARATOR ', ') restDaysNames 
    FROM employee_schedule es 
    INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk 
    LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk 
    INNER JOIN employee_rest_days emrs ON emr.employee_rest_day_id = emrs.employee_rest_day_id_fk  
    WHERE s.schedule_id = ? AND ( ? BETWEEN emr.date_from AND emr.date_to ) AND ( ? BETWEEN es.date_from AND es.date_to ) 
    GROUP BY s.schedule_id,es.created_at,dateFrom,dateTo,scheduleRange,es.date_from,es.date_to ORDER BY DATE_FORMAT(es.date_from,'%Y-%m-%d') DESC, 
    DATE_FORMAT(es.date_to,'%Y-%m-%d') ASC LIMIT 1`,
          [scheduleId, currDateString, currDateString]
        )
      )[0];
      return { employeeName: employeeName.fullName, schedule: { ...schedule } };
    } catch (error) {
      throw new InternalServerErrorException(error);
    }
  }

  async getEmployeeSchedule(employeeId: string) {
    try {
      const employeeName = (await this.client.call<string, string, { fullName: string }>({
        action: 'send',
        payload: employeeId,
        pattern: 'get_employee_name',
        onError: (error) => new NotFoundException(error),
      })) as { fullName: string };

      const schedule = (
        await this.rawQuery<
          string,
          {
            id: string;
            scheduleName: string;
            scheduleType: ScheduleType;
            timeIn: string;
            lunchOut: string;
            lunchIn: string;
            timeOut: string;
            scheduleBase: string;
            restDaysNumbers: string;
            restDaysNames: string;
          }
        >(
          `SELECT 
          s.schedule_id id,
          s.name scheduleName, 
          s.schedule_type scheduleType, 
          s.time_in timeIn,
          s.lunch_out lunchOut,
          s.lunch_in lunchIn, 
          s.time_out timeOut, 
          s.shift shift,
          s.schedule_base scheduleBase,
          DATE_FORMAT(emr.date_from,'%Y-%m-%d') dateFrom,
          DATE_FORMAT(emr.date_to,'%Y-%m-%d') dateTo,
          GROUP_CONCAT(emrs.rest_day SEPARATOR ', ') restDaysNumbers,
          GROUP_CONCAT(get_weekday((emrs.rest_day - 1)) SEPARATOR ', ') restDaysNames,
          datediff(emr.date_to, emr.date_from) duration  
      FROM employee_schedule es 
      INNER JOIN schedule s ON s.schedule_id = es.schedule_id_fk 
      LEFT JOIN employee_rest_day emr ON emr.employee_id_fk = es.employee_id_fk 
      INNER JOIN employee_rest_days emrs ON emr.employee_rest_day_id = emrs.employee_rest_day_id_fk  
      WHERE emr.employee_id_fk = ? GROUP BY s.schedule_id,es.created_at,
      dateFrom,
      dateTo,duration ORDER BY DATE_FORMAT(emr.date_from,'%Y-%m-%d') DESC, duration ASC LIMIT 1`,
          [employeeId]
        )
      )[0];
      return { employeeName: employeeName.fullName, schedule: { ...schedule } };
    } catch (error) {
      throw new InternalServerErrorException(error);
    }
  }

  async deleteEmployeeSchedule(employeeScheduleDto: DeleteEmployeeScheduleDto) {
    const { employeeId, dateFrom, dateTo } = employeeScheduleDto;
    // schedule + every rest-day row of the same range (findOne removed only one rest day; null date_to matched any)
    const result = await this.dataSource.transaction(async (entityManager) =>
      this.removeScheduleRange(employeeId, dateFrom, dateTo ?? null, entityManager)
    );
    const affected = (result as { affectedRows?: number })?.affectedRows ?? 0;
    if (affected > 0) return { employeeScheduleDto };
    throw new NotFoundException('Schedule not found');
  }

  async getEmployeeScheduleByGroupId(customGroupId: string) {
    return customGroupId;
  }
}
