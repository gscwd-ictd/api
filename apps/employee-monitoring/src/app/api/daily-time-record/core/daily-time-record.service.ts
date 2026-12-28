import { ExclusiveJob } from '../../../utils/exclusive-job.decorator';
import { PASS_SLIP_COVERS_DTR_TIME_OUT_SQL, PASS_SLIP_DEBITED_ON_DATE_SQL } from '../../pass-slip/core/pass-slip-deduction.util';
import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { MicroserviceClient } from '@gscwd-api/microservices';
import { CreateDtrRemarksDto, DailyTimeRecord, DtrCorrection, UpdateDailyTimeRecordDto, UpdateDtrRemarksDto } from '@gscwd-api/models';
import {
  IvmsEntry,
  EmployeeScheduleType,
  MonthlyDtrItemType,
  DtrDeductionType,
  ReportHalf,
  getDayRange1stHalf,
  getDayRange2ndHalf,
} from '@gscwd-api/utils';
import { HttpException, HttpStatus, Injectable, InternalServerErrorException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import dayjs = require('dayjs');
import { EmployeesService } from '../../employees/core/employees.service';
import { HolidaysService } from '../../holidays/core/holidays.service';
import { LeaveCardLedgerDebitService } from '../../leave/components/leave-card-ledger-debit/core/leave-card-ledger-debit.service';
import { EmployeeScheduleService } from '../components/employee-schedule/core/employee-schedule.service';
import { WorkSuspensionService } from '../../work-suspension/core/work-suspension.service';
import { applyWorkSuspensionToDtr } from '../../work-suspension/core/work-suspension-dtr.util';
import { LeaveCreditDeductionsService } from '../../leave/components/leave-credit-deductions/core/leave-credit-deductions.service';

@Injectable()
export class DailyTimeRecordService extends CrudHelper<DailyTimeRecord> {
  constructor(
    private readonly crudService: CrudService<DailyTimeRecord>,
    private readonly client: MicroserviceClient,
    private readonly employeeScheduleService: EmployeeScheduleService,
    private readonly holidayService: HolidaysService,
    private readonly leaveCardLedgerDebitService: LeaveCardLedgerDebitService,
    private readonly employeeService: EmployeesService,
    private readonly workSuspensionService: WorkSuspensionService,
    private readonly leaveCreditDeductionsService: LeaveCreditDeductionsService
  ) {
    super(crudService);
  }

  async getAllDTR() {
    return await this.client.call({
      action: 'send',
      payload: {},
      pattern: 'get_all_records',
      onError: (error) => new NotFoundException(error),
    });
  }

  //get_entries_the_day_and_the_next
  async getEntriesTheDayAndTheNext(entry: { companyId: string; date: Date }) {
    return (await this.client.call<string, { companyId: string; date: Date }, string>({
      action: 'send',
      payload: entry,
      pattern: 'get_entries_the_day_and_the_next',
      // face scan (IVMS) service did not answer: a clear 503 instead of Error('[object Object]')
      onError: () => new ServiceUnavailableException('The face scan (IVMS) service is not responding.'),
    })) as string;
  }

  /** first face scan of every employee on a date, keyed by face scan ID (company ID without the dash) */
  async getFirstFaceScansByDate(date: string) {
    return ((await this.client.call<string, { date: string }, { id: string; timeIn: string }[]>({
      action: 'send',
      payload: { date },
      pattern: 'get_first_entries_by_date',
      onError: () => new ServiceUnavailableException('The face scan (IVMS) service is not responding.'),
    })) ?? []) as { id: string; timeIn: string }[];
  }

  async getHasIvms(data: { companyId: string; entryDate: Date }) {
    return (await this.client.call<string, { companyId: string; entryDate: Date }, boolean>({
      action: 'send',
      payload: data,
      pattern: 'get_has_ivms',
      // face scan (IVMS) service did not answer: a clear 503 instead of Error('[object Object]')
      onError: () => new ServiceUnavailableException('The face scan (IVMS) service is not responding.'),
    })) as boolean;
  }

  private getDayRange(numberOfDays: number) {
    switch (numberOfDays) {
      case 15:
        return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
      case 28:
        return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28];
      case 29:
        return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29];
      case 30:
        return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30];
      case 31:
        return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31];
      default:
        return [9, 31];
    }
  }

  async getEmployeeDtrByMonthAndYear(companyId: string, year: number, month: number, half: ReportHalf) {
    const daysInMonth = dayjs(year + '-' + month + '-' + '01').daysInMonth();
    const dayRange = this.getDayRange(daysInMonth);
    const days =
      half === ReportHalf.FIRST_HALF
        ? getDayRange1stHalf()
        : half === ReportHalf.SECOND_HALF
        ? getDayRange2ndHalf(daysInMonth)
        : typeof half === 'undefined' || half === ''
        ? dayRange
        : [];
    //#region for map
    const dtrDays: MonthlyDtrItemType[] = (await Promise.all(
      days.map(async (dtrDay, idx) => {
        const currDate = dayjs(year + '-' + month + '-' + dtrDay).toDate();
        const holidayType = await this.holidayService.getHolidayTypeByDate(currDate);

        try {
          const dtr = await this.getDtrByCompanyIdAndDay({ companyId, date: dayjs(dayjs(currDate).format('YYYY-MM-DD')).toDate() });

          return { day: dayjs(currDate).format('YYYY-MM-DD'), holidayType, ...dtr };
        } catch {
          const currDate = dayjs(year + '-' + month + '-' + dtrDay).toDate();
          // #region rework get only id by company_id;
          const employeeDetails = await this.employeeScheduleService.getEmployeeDetailsByCompanyId(companyId);
          // #endregion
          const { remarks } = (
            await this.rawQuery(`SELECT get_dtr_remarks(?,?,?) remarks;`, [employeeDetails.userId, currDate, employeeDetails.companyId])
          )[0];

          return {
            day: dayjs(currDate).format('YYYY-MM-DD'),
            holidayType,
            schedule: {
              id: null,
              lunchIn: null,
              esDateFrom: null,
              esDateTo: null,
              dateFrom: null,
              scheduleRange: null,
              dateTo: null,
              scheduleBase: null,
              lunchOut: null,
              restDaysNames: null,
              restDaysNumbers: null,
              schedule: null,
              scheduleName: null,
              scheduleType: null,
              shift: null,
              timeIn: null,
              timeOut: null,
            },
            dtr: {
              companyId: null,
              createdAt: null,
              deletedAt: null,
              dtrDate: null,
              id: null,
              lunchIn: null,
              lunchOut: null,
              timeIn: null,
              timeOut: null,
              updatedAt: null,
              remarks,
            },
            summary: {
              noOfLates: null,
              totalMinutesLate: null,
              noOfUndertimes: null,
              totalMinutesUndertime: null,
              isHalfDay: null,
              noAttendance: null,
            },
          };
        }
      })
    )) as MonthlyDtrItemType[];
    //#endregion map

    const summary = await this.getSummary(dtrDays);

    return { dtrDays, summary };
  }

  async getSummary(dtrDays: MonthlyDtrItemType[]) {
    let noOfTimesLate = 0;
    let totalMinutesLate = 0;
    let noOfTimesUndertime = 0;
    let totalMinutesUndertime = 0;
    const noAttendance = [];
    let noOfTimesHalfDay = 0;
    const lateDates: number[] = [];
    const undertimeDates: number[] = [];
    const halfDayDates: number[] = [];

    const summaryResult = await Promise.all(
      dtrDays.map(async (dtrDay: MonthlyDtrItemType) => {
        const { summary, dtr, day, holidayType, schedule } = dtrDay;
        noOfTimesLate += summary.noOfLates;
        totalMinutesLate += summary.totalMinutesLate;

        if (summary.noOfLates > 0) {
          const day = dayjs(dtr.dtrDate).date();
          lateDates.push(day);
        }

        if (summary.noAttendance > 0) {
          noAttendance.push(parseInt(dayjs(day).format('D')));
        }

        if (summary.isHalfDay) {
          const day = dayjs(dtr.dtrDate).date();
          noOfTimesHalfDay += 1;
          halfDayDates.push(day);
        }

        noOfTimesUndertime += summary.noOfTimesUndertime;
        totalMinutesUndertime += summary.totalMinutesUndertime;

        if (summary.noOfTimesUndertime > 0) {
          const day = dayjs(dtr.dtrDate).date();
          undertimeDates.push(day);
        }
      })
    );
    return {
      noOfTimesLate,
      totalMinutesLate,
      lateDates,
      noOfTimesHalfDay,
      noOfTimesUndertime,
      totalMinutesUndertime,
      undertimeDates,
      noAttendance,
      halfDayDates,
    };
  }

  /** DTR time columns come back from MySQL as 'HH:mm:ss' strings even though the entity types them as numbers. */
  private logString(value: unknown): string | null {
    return value === null || value === undefined || value === '' ? null : String(value);
  }

  //#region lates,undertimes,halfday functionalities

  async getLatesUndertimesNoAttendancePerDay(dtr: DailyTimeRecord, schedule: EmployeeScheduleType, employeeId: string) {
    let minutesLate = 0;
    let noOfLates = 0;
    let noOfUndertimes = 0;
    let minutesUndertime = 0;
    let isHalfDay = false;
    let noAttendance = 0;

    const workSuspensionStart = dayjs(await this.workSuspensionService.getWorkSuspensionStart(schedule.timeOut, dtr.dtrDate));
    const timeOutDay = schedule.shift === 'night' ? '2024-01-02 ' : '2024-01-01 ';

    const restDays = typeof schedule.restDaysNumbers === 'undefined' ? [] : schedule.restDaysNumbers.split(', ');
    const day = dayjs(dayjs(dtr.dtrDate).format('YYYY-MM-DD')).format('d');
    const isRestDay = restDays.includes(day);
    const isHoliday = await this.holidayService.isHoliday(dtr.dtrDate);

    const isWithLunch = schedule.lunchOut !== null && schedule.lunchIn !== null ? true : false;

    const restHourStart = isWithLunch ? dayjs('2024-01-01 ' + schedule.lunchOut) : dayjs('2024-01-01 ' + schedule.timeIn).add(4, 'h');

    const restHourEnd = isWithLunch ? dayjs('2024-01-01 ' + schedule.lunchIn) : dayjs('2024-01-01 ' + schedule.timeIn).add(5, 'h');

    const dtrRemarks = (
      await this.rawQuery(`SELECT remarks FROM daily_time_record WHERE company_id_fk = ? AND dtr_date=?`, [dtr.companyId, dtr.dtrDate])
    )[0].remarks as string;

    const isLNDRemarks = dtrRemarks !== null ? dtrRemarks.replace(/ /g, '').includes('L&D') || dtrRemarks.includes('Office Event') : false;

    const overtimeApplicationCount = (
      await this.rawQuery(
        `
        SELECT COUNT(DISTINCT oa.overtime_application_id) countOvertime
          FROM overtime_application oa 
        INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id
        WHERE oe.employee_id_fk = ? AND DATE_FORMAT(oa.planned_date,'%Y-%m-%d') = ?;
    `,
        [employeeId, dtr.dtrDate]
      )
    )[0].countOvertime;

    const suspensionHours = await this.workSuspensionService.getWorkSuspensionBySuspensionDate(dtr.dtrDate);
    const suspensionTimeOutDay = schedule.shift === 'night' ? dayjs(dtr.dtrDate.toString()).add(1, 'day').format('YYYY-MM-DD') : dtr.dtrDate;

    const timeOutWithinRestHours =
      dayjs(timeOutDay + dtr.timeOut).isSame(restHourStart) ||
      (dayjs(timeOutDay + dtr.timeOut).isAfter(restHourStart) && dayjs(timeOutDay + dtr.timeOut).isBefore(restHourEnd)) ||
      dayjs(timeOutDay + dtr.timeOut).isSame(restHourEnd);

    const realTimeOutDay = schedule.shift === 'night' ? dtr.dtrDate + ' ' : dayjs(dtr.dtrDate).add(1, 'D').format('YYYY-MM-DD') + ' ';

    const timeoutIsSameOrAfterWorkSuspensionStart =
      dayjs(realTimeOutDay + dtr.timeOut).isSame(workSuspensionStart) || dayjs(realTimeOutDay + dtr.timeOut).isAfter(workSuspensionStart);

    if (!isHoliday && !isRestDay && !isLNDRemarks) {
      //uncomment just in case
      //if (schedule.shift === 'day') {

      // const lateMorning = isWithLunch
      //   ? dayjs(dayjs('2024-01-01 ' + dtr.timeIn).format('YYYY-MM-DD HH:mm')).diff(
      //       dayjs('2024-01-01 ' + schedule.timeIn).format('YYYY-MM-DD HH:mm'),
      //       'm'
      //     )
      //   : dayjs('2024-01-01 ' + dtr.timeIn).isAfter(restHourEnd)
      // ? dayjs(dayjs('2024-01-01 ' + dtr.timeIn).format('YYYY-MM-DD HH:mm:00')).diff(
      //     dayjs('2024-01-01 ' + schedule.timeOut).format('YYYY-MM-DD HH:mm:00'),
      //     'm'
      //   )
      //   : 0;

      const lateMorning = isWithLunch
        ? dayjs(dayjs('2024-01-01 ' + dtr.timeIn).format('YYYY-MM-DD HH:mm')).diff(
            dayjs('2024-01-01 ' + schedule.timeIn).format('YYYY-MM-DD HH:mm'),
            'm'
          )
        : dayjs('2024-01-01 ' + dtr.timeIn).isAfter(restHourEnd)
        ? dayjs(dayjs('2024-01-01 ' + dtr.timeIn).format('YYYY-MM-DD HH:mm:00')).diff(dayjs(restHourEnd).format('YYYY-MM-DD HH:mm:00'), 'm')
        : dayjs(dayjs('2024-01-01 ' + dtr.timeIn).format('YYYY-MM-DD HH:mm')).diff(
            dayjs('2024-01-01 ' + schedule.timeIn).format('YYYY-MM-DD HH:mm'),
            'm'
          );

      const lateAfternoon = isWithLunch
        ? dayjs(dayjs('2024-01-01 ' + dtr.lunchIn).format('YYYY-MM-DD HH:mm')).diff(
            dayjs('2024-01-01' + schedule.lunchIn)
              .add(29, 'minute')
              .format('YYYY-MM-DD HH:mm'),
            'm'
          )
        : 0;

      if (lateMorning > 0) {
        minutesLate += lateMorning;
        noOfLates += 1;
      }

      if (isWithLunch && dtr.timeIn !== null && dtr.lunchOut !== null && dtr.lunchIn !== null && lateAfternoon > 0) {
        minutesLate += lateAfternoon;
        noOfLates += 1;
      }

      // half day hapon pumasok without lunch
      if (
        !isWithLunch &&
        (dayjs('2024-01-01 ' + dtr.timeIn).isAfter(restHourEnd) ||
          dayjs('2024-01-01 ' + dtr.timeIn).isSame(restHourEnd) ||
          (dayjs('2024-01-01 ' + dtr.timeIn).isSame(restHourStart) &&
            dayjs('2024-01-01 ' + dtr.timeIn).isBefore(restHourEnd) &&
            dayjs('2024-01-01 ' + dtr.timeIn).isAfter(restHourStart)))
      ) {
        isHalfDay = true;
        if (dayjs('2024-01-01 ' + dtr.timeIn).isAfter(restHourEnd)) noOfLates += 1;
      }

      //half day morning pumasok without lunch
      if (
        // !isWithLunch &&
        (dayjs(timeOutDay + dtr.timeOut).isSame(restHourStart) || dayjs(timeOutDay + dtr.timeOut).isAfter(restHourStart)) &&
        (dayjs(timeOutDay + dtr.timeOut).isBefore(restHourEnd) || dayjs(timeOutDay + dtr.timeOut).isSame(restHourEnd))
      ) {
        if (suspensionHours > 0) {
          if (dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isBefore(workSuspensionStart)) {
            noOfUndertimes = 1;
            isHalfDay = true;
          }
        } else {
          noOfUndertimes = 1;
          isHalfDay = true;
        }
      }

      if (restHourStart.isBefore(dayjs('2024-01-01 ' + schedule.timeIn).add(4, 'h')) && timeOutWithinRestHours) {
        isHalfDay = false;
      }

      if (isWithLunch && dtr.timeIn === null && dtr.lunchOut === null && dtr.lunchIn !== null && lateAfternoon > 0) {
        /*
            if no attendance morning and late in the afternoon in, therefore count minutes late and at the same time no of lates
            
            if no attendance in the morning and not late in the afternoon count as halfday and add in noOfLates 
        */
        //MORNING HALFDAY LATE AFTERNOON
        isHalfDay = true;
        minutesLate += lateAfternoon; //+ 240;
        noOfLates += 2;
      }

      if (!isWithLunch && dtr.timeIn === null && dtr.lunchOut === null && lateAfternoon > 0) {
        isHalfDay = true;
        minutesLate += lateAfternoon; //+ 240;
        noOfLates += 2;
      }

      if (isWithLunch && dtr.timeIn === null && dtr.lunchOut === null && dtr.lunchIn !== null && lateAfternoon <= 0) {
        isHalfDay = true;
        noOfLates = 1;
      }

      if (isWithLunch && dtr.timeIn !== null && dtr.lunchOut !== null && lateMorning > 0 && dtr.lunchIn === null && dtr.timeOut === null) {
        minutesLate += isNaN(lateAfternoon) ? 0 : lateAfternoon;
        isHalfDay = true;
        noOfUndertimes = 1;
      }

      if (dtr.timeIn !== null && dtr.lunchOut !== null && lateMorning <= 0 && dtr.lunchIn === null && dtr.timeOut === null) {
        isHalfDay = true;
        noOfUndertimes = 1;
      }

      if (
        dtr.timeIn !== null &&
        dtr.lunchOut !== null &&
        lateMorning <= 0 &&
        dtr.lunchIn === null &&
        dtr.timeOut === null &&
        (dayjs(timeOutDay + dtr.timeOut).isAfter(workSuspensionStart) || dayjs(timeOutDay + dtr.timeOut).isSame(workSuspensionStart))
      ) {
        isHalfDay = false;
        noOfUndertimes = 0;
      }

      //half day - pm time in
      if (
        isWithLunch === false &&
        (dayjs('2024-01-01 ' + dtr.timeIn).isAfter(restHourStart) || dayjs('2024-01-01 ' + dtr.timeIn).isSame(restHourStart)) &&
        (dayjs('2024-01-01 ' + dtr.timeIn).isSame(restHourEnd) || dayjs('2024-01-01 ' + dtr.timeIn).isBefore(restHourEnd))
      ) {
        isHalfDay = true;
        minutesLate = lateAfternoon; //+ 240;
        noOfLates = 1;
      }

      //halfday-am time in
      if (
        (dayjs(dtr.dtrDate + ' ' + dtr.timeIn).isBefore(restHourStart) && dayjs(timeOutDay + dtr.timeOut).isSame(restHourStart)) ||
        (dayjs(dtr.dtrDate + ' ' + dtr.timeIn).isBefore(restHourStart) &&
          dayjs(timeOutDay + dtr.timeOut).isAfter(restHourStart) &&
          dayjs(timeOutDay + dtr.timeOut).isAfter(restHourStart) &&
          (dayjs(timeOutDay + dtr.timeOut).isBefore(restHourEnd) || dayjs(dtr.dtrDate + ' ' + dtr.timeOut).isSame(restHourEnd)))
      ) {
        //isWithLunch === false &&
        isHalfDay = true;
        noOfUndertimes = 1;
        if (dayjs(timeOutDay + dtr.timeOut).isAfter(workSuspensionStart) || dayjs(timeOutDay + dtr.timeOut).isSame(workSuspensionStart)) {
          isHalfDay = false;
          noOfUndertimes = 0;
        }
      }

      if (
        (dayjs('2024-01-01 ' + dtr.timeIn).isBefore(restHourStart) && dayjs(timeOutDay + dtr.timeOut).isSame(restHourStart)) ||
        (dayjs('2024-01-01 ' + ' ' + dtr.timeIn).isBefore(restHourStart) &&
          dayjs(timeOutDay + dtr.timeOut).isAfter(restHourStart) &&
          dayjs(timeOutDay + dtr.timeOut).isAfter(restHourStart) &&
          (dayjs(timeOutDay + dtr.timeOut).isBefore(restHourEnd) || dayjs(timeOutDay + dtr.timeOut).isSame(restHourEnd)) &&
          (dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isAfter(workSuspensionStart) ||
            dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isSame(workSuspensionStart)))
      ) {
        //isWithLunch === false &&
        isHalfDay = false;
        noOfUndertimes = 0;
        //isWithLunch === false &&
      }

      //}

      if (
        dtr.lunchIn === null &&
        dtr.lunchOut === null &&
        dtr.timeIn === null &&
        dtr.timeOut === null &&
        schedule.scheduleName !== null &&
        dtrRemarks.length === 0
      ) {
        noAttendance = 1;
      }

      const passSlipsNatureOfBusiness = (await this.rawQuery(
        `
      SELECT nature_of_business natureOfBusiness  FROM pass_slip ps 
        INNER JOIN pass_slip_approval psa ON ps.pass_slip_id = psa.pass_slip_id_fk
      WHERE ps.employee_id_fk = ? 
      AND DATE_FORMAT(ps.date_of_application,'%Y-%m-%d') = ?
      AND psa.status = 'approved';
      `,
        [employeeId, dtr.dtrDate]
      )) as { natureOfBusiness: string }[];

      const workSuspensionRestHourStart = isWithLunch
        ? dayjs(dtr.dtrDate + ' ' + schedule.lunchOut)
        : dayjs(dtr.dtrDate + ' ' + schedule.timeIn).add(4, 'h');

      const workSuspensionRestHourEnd = isWithLunch
        ? dayjs(dtr.dtrDate + ' ' + schedule.lunchIn)
        : dayjs(dtr.dtrDate + ' ' + schedule.timeIn).add(5, 'h');

      let passSlipNatureOfBusiness: string = null;
      if (passSlipsNatureOfBusiness.length > 0)
        passSlipNatureOfBusiness = passSlipsNatureOfBusiness[passSlipsNatureOfBusiness.length - 1].natureOfBusiness;

      if (!timeOutWithinRestHours && suspensionHours <= 0) {
        minutesUndertime = dayjs(dayjs('2023-01-01 ' + schedule.timeOut).format('YYYY-MM-DD HH:mm')).diff(
          dayjs('2023-01-01 ' + dtr.timeOut).format('YYYY-MM-DD HH:mm'),
          'm'
        );
      } else if (dayjs('2024-01-01 ' + dtr.timeOut).isAfter(restHourEnd) && !timeOutWithinRestHours) {
        minutesUndertime = dayjs(dayjs('2023-01-01 ' + schedule.timeOut).format('YYYY-MM-DD HH:mm')).diff(
          dayjs('2023-01-01 ' + dtr.timeOut).format('YYYY-MM-DD HH:mm'),
          'm'
        );
      } else if (timeOutWithinRestHours && suspensionHours === 0) {
        minutesUndertime = dayjs(dayjs('2024-01-01 ' + schedule.timeOut).format('YYYY-MM-DD HH:mm')).diff(
          restHourEnd.format('YYYY-MM-DD HH:mm'),
          'm'
        );
      } else {
        minutesUndertime = 0;
      }

      if (dayjs('2024-01-01 ' + dtr.timeOut).isBefore(restHourStart) && !timeOutWithinRestHours) {
        minutesUndertime =
          dayjs(dayjs('2024-01-01 ' + schedule.timeOut).format('YYYY-MM-DD HH:mm')).diff(
            dayjs(timeOutDay + dtr.timeOut).format('YYYY-MM-DD HH:mm'),
            'm'
          ) - 60;
      }

      if (timeoutIsSameOrAfterWorkSuspensionStart && suspensionHours > 0) {
        minutesUndertime = 0;
      }
      //minutesUndertime if there is work suspension;
      if (timeOutWithinRestHours && suspensionHours < 4 && suspensionHours > 0) {
        if (
          dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isAfter(workSuspensionStart) ||
          dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isSame(workSuspensionStart)
        )
          isHalfDay = false;
        else isHalfDay = true;
        //noOfLates += 1;
      }

      if (minutesUndertime > 0) {
        noOfUndertimes = 1;
      }

      if (
        dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isBefore(workSuspensionStart) &&
        dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).isBefore(workSuspensionRestHourStart)
      ) {
        minutesUndertime = !timeOutWithinRestHours
          ? dayjs(dayjs(workSuspensionStart).format('YYYY-MM-DD HH:mm')).diff(
              dayjs(suspensionTimeOutDay + ' ' + dtr.timeOut).format('YYYY-MM-DD HH:mm'),
              'm'
            )
          : 0;
        noOfUndertimes = 1;
      }

      if (suspensionHours === 4) {
        isHalfDay = false;
      }

      if (suspensionHours === 8) {
        isHalfDay = false;
        minutesUndertime = 0;
        minutesLate = 0;
        noAttendance = 0;
        noOfLates = 0;
        noOfUndertimes = 0;
      }
    }

    const result = {
      minutesLate,
      noOfLates,
      noOfUndertimes,
      minutesUndertime: minutesUndertime > 0 ? minutesUndertime : 0,
      noAttendance,
      isHalfDay,
    };

    // WHOLE_DAY / TIME_OF_DAY suspensions (LEGACY keeps the logic above)
    if (!isHoliday && !isRestDay && !isLNDRemarks && schedule?.timeIn && schedule?.timeOut) {
      const suspensionWindow = await this.workSuspensionService.getSuspensionWindow(dayjs(dtr.dtrDate).toDate(), schedule);
      if (suspensionWindow.isSuspended) {
        return await this.excludeWellnessPassUndertime(
          applyWorkSuspensionToDtr(
            suspensionWindow,
            schedule,
            {
              timeIn: this.logString(dtr.timeIn),
              lunchOut: this.logString(dtr.lunchOut),
              lunchIn: this.logString(dtr.lunchIn),
              timeOut: this.logString(dtr.timeOut),
            },
            result
          ),
          dtr,
          schedule,
          employeeId
        );
      }
    }

    return await this.excludeWellnessPassUndertime(result, dtr, schedule, employeeId);
  }

  /**
   * A Wellness Pass is free time (up to 4 hours a quarter; any excess is charged to the leave ledger by the pass
   * slip itself). The part of the undertime that falls inside an approved Wellness Pass (pass slip out -> pass slip
   * in, or the schedule time out when the employee did not come back) is not undertime. If nothing is left, the day
   * is not an undertime / half day either. Used by the DTR page and the Report on Attendance.
   */
  private async excludeWellnessPassUndertime<
    T extends { noOfUndertimes: number; minutesUndertime: number; isHalfDay: boolean; noOfLates: number; minutesLate: number }
  >(result: T, dtr: DailyTimeRecord, schedule: EmployeeScheduleType, employeeId: string): Promise<T> {
    if (!result || (result.noOfUndertimes <= 0 && result.minutesUndertime <= 0 && !result.isHalfDay)) return result;
    if (!schedule?.timeOut || !dtr?.timeOut) return result;
    const toMin = (t: unknown) => {
      if (t === null || t === undefined || t === '') return null;
      const [h, m] = String(t).split(':').map(Number);
      return isNaN(h) || isNaN(m) ? null : h * 60 + m;
    };
    const scheduleOut = toMin(schedule.timeOut);
    const dtrOut = toMin(dtr.timeOut);
    if (scheduleOut === null || dtrOut === null || dtrOut >= scheduleOut) return result;

    const wellness = (await this.rawQuery(
      `SELECT TIME_FORMAT(ps.time_out, '%H:%i') timeOut, TIME_FORMAT(ps.time_in, '%H:%i') timeIn
         FROM pass_slip ps
        INNER JOIN pass_slip_approval psa ON psa.pass_slip_id_fk = ps.pass_slip_id
        WHERE ps.employee_id_fk = ? AND ps.nature_of_business = 'Wellness Pass' AND ps.deleted_at IS NULL
          AND ps.time_out IS NOT NULL
          AND ps.date_of_application >= ? AND ps.date_of_application < DATE_ADD(?, INTERVAL 1 DAY)
          AND psa.status IN ('approved', 'approved with medical certificate', 'approved without medical certificate');`,
      [employeeId, dayjs(dtr.dtrDate).format('YYYY-MM-DD'), dayjs(dtr.dtrDate).format('YYYY-MM-DD')]
    )) as { timeOut: string; timeIn: string | null }[];
    if (wellness.length === 0) return result;

    // undertime window: DTR time out -> schedule time out (lunch break not counted)
    const lunchStart = toMin(schedule.lunchOut) ?? (toMin(schedule.timeIn) ?? 0) + 240;
    const lunchEnd = toMin(schedule.lunchIn) ?? lunchStart + 60;
    const overlap = (a1: number, a2: number, b1: number, b2: number) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
    let covered = 0;
    for (const w of wellness) {
      const out = toMin(w.timeOut);
      // the Wellness Pass explains the early time out only if the employee went out on it at (about) that time
      if (out === null || out > dtrOut + 15) continue;
      const back = Math.min(toMin(w.timeIn) ?? scheduleOut, scheduleOut);
      if (back <= dtrOut) continue;
      covered += back - dtrOut - overlap(dtrOut, back, lunchStart, lunchEnd);
    }
    if (covered <= 0) return result;

    const minutesUndertime = Math.max(0, result.minutesUndertime - covered);
    const fullyCovered = minutesUndertime === 0;
    return {
      ...result,
      minutesUndertime,
      noOfUndertimes: fullyCovered ? 0 : result.noOfUndertimes,
      // a half day that came only from leaving early on a Wellness Pass is not a half day
      isHalfDay: fullyCovered && result.noOfLates === 0 ? false : result.isHalfDay,
    };
  }
  //#endregion

  async getDtrByCompanyIdAndDay(data: { companyId: string; date: Date }) {
    const dateCurrent = dayjs(data.date).toDate();
    try {
      const id = data.companyId.replace('-', '');

      //const employeeDetails = await this.employeeScheduleService.getEmployeeDetailsByCompanyId(data.companyId);
      const employeeDetails = (
        (await this.rawQuery(
          `SELECT _id userId,user_role userRole, company_id companyId FROM ${process.env.HRMS_DB_NAME}employees emp WHERE emp.company_id = ?`,
          [data.companyId]
        )) as {
          userId: string;
          userRole: string;
          companyId: string;
        }[]
      )[0];

      const schedule = (await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeDetails.userId, dateCurrent)).schedule;

      const restDays =
        typeof schedule === 'undefined' ? [] : typeof schedule.restDaysNumbers === 'undefined' ? [] : schedule.restDaysNumbers.split(', ');

      const day = dayjs(dayjs(dateCurrent).format('YYYY-MM-DD')).format('d');

      const { leaveDateStatus } = (await this.rawQuery(`SELECT get_leave_date_status(?,?) leaveDateStatus;`, [employeeDetails.userId, data.date]))[0];

      const isRestDay: boolean = restDays.includes(day) ? true : false;

      const employeeIvmsDtr = (await this.client.call<string, { companyId: string; date: Date }, IvmsEntry[]>({
        action: 'send',
        payload: { companyId: id, date: dateCurrent },
        pattern: 'get_dtr_by_company_id_and_date',
        onError: (error) => {
          throw new NotFoundException(error);
        },
      })) as IvmsEntry[];

      let hasPendingDtrCorrection = false;
      let dtrCorrection: DtrCorrection;

      const overtimeApplication = (
        await this.rawQuery(
          `
        SELECT COUNT(DISTINCT oa.overtime_application_id) otCount FROM overtime_application oa 
          INNER JOIN overtime_employee oe ON oe.overtime_application_id_fk = oa.overtime_application_id 
        WHERE oe.employee_id_fk = ?
        AND oa.status = 'approved' AND DATE_FORMAT(oa.planned_date,'%Y-%m-%d') = ?;
      `,
          [employeeDetails.userId, dayjs(dateCurrent).format('YYYY-MM-DD')]
        )
      )[0].otCount;

      const isOt = overtimeApplication === '0' ? false : true;

      const isHoliday = await this.holidayService.isHoliday(data.date);
      //1. check if employee is in dtr table in the current date;
      const currEmployeeDtr = await this.findByCompanyIdAndDate(data.companyId, dateCurrent);
      const { remarks } = (
        await this.rawQuery(`SELECT get_dtr_remarks(?,?,?) remarks;`, [
          employeeDetails.userId,
          dayjs(dateCurrent).format('YYYY-MM-DD'),
          employeeDetails.companyId,
        ])
      )[0];

      //1.2 if not in current mysql daily_time_record save data fetched from ivms
      if (currEmployeeDtr === null) {
        //if schedule is regular
        await this.saveDtr(data.companyId, employeeIvmsDtr, schedule);
        //if schedule is night shift tabok2
      } else {
        if (schedule.id !== currEmployeeDtr.scheduleId)
          await this.crud().update({ dto: { scheduleId: { id: schedule.id } }, updateBy: { id: currEmployeeDtr.id } });
        if (currEmployeeDtr.hasCorrection !== true) await this.updateDtr(currEmployeeDtr, employeeIvmsDtr, schedule);
        hasPendingDtrCorrection = await this.hasPendingDtrCorrection(currEmployeeDtr.id);
        dtrCorrection = await this.getDtrCorrection(currEmployeeDtr.id);
      }
      const dtr = await this.findByCompanyIdAndDate(data.companyId, dateCurrent);

      const latesUndertimesNoAttendance = await this.getLatesUndertimesNoAttendancePerDay(dtr, schedule, employeeDetails.userId);

      //1.1 compute late by the day
      const { noOfLates, noOfUndertimes } = latesUndertimesNoAttendance;

      if (employeeDetails.userRole !== 'job_order') {
        const leaveCardItem = await this.leaveCardLedgerDebitService
          .crud()
          .findOneOrNull({ find: { where: { dailyTimeRecordId: { id: dtr.id }, dtrDeductionType: DtrDeductionType.TARDINESS } } });
        if (noOfLates > 0 && !latesUndertimesNoAttendance.isHalfDay) {
          //insert to leave card ledger debit;
          //insert only if permanent or casual;
          let debitValue = 0;

          if (!leaveCardItem) {
            debitValue = (await this.rawQuery(`SELECT get_debit_value(?) debitValue;`, [dtr.id]))[0].debitValue;

            await this.addDtrLedgerDebitOnce({
              dailyTimeRecordId: dtr,
              debitValue,
              createdAt: dtr.dtrDate,
              dtrDeductionType: DtrDeductionType.TARDINESS,
            });
          } else {
            const currentDebitValue = (await this.rawQuery(`SELECT get_debit_value(?) debitValue;`, [dtr.id]))[0].debitValue;
            if (currentDebitValue !== leaveCardItem.debitValue) {
              await this.removeDtrLedgerDebit(leaveCardItem);
            }
          }
          //1.2 compute undertime by the day
        } else if (noOfLates === 0 && !latesUndertimesNoAttendance.isHalfDay) {
          //remove debit and deduction
          if (leaveCardItem) {
            await this.removeDtrLedgerDebit(leaveCardItem);
          }
        } else if (noOfLates > 0 && latesUndertimesNoAttendance.isHalfDay && latesUndertimesNoAttendance.minutesLate > 0) {
          const debitValue = latesUndertimesNoAttendance.minutesLate / 480;
          if (!leaveCardItem) {
            await this.addDtrLedgerDebitOnce({
              dailyTimeRecordId: dtr,
              debitValue,
              createdAt: dtr.dtrDate,
              dtrDeductionType: DtrDeductionType.TARDINESS,
            });
          }
        }

        if (!latesUndertimesNoAttendance.isHalfDay) {
          //check for dtr halfdays in ledger
          const leaveCardItemHalfDay = await this.leaveCardLedgerDebitService
            .crud()
            .findOneOrNull({ find: { where: { dailyTimeRecordId: { id: dtr.id }, dtrDeductionType: DtrDeductionType.HALFDAY } } });
          if (leaveCardItemHalfDay) {
            await this.removeDtrLedgerDebit(leaveCardItemHalfDay);
          }
        }

        if (noOfUndertimes === 0) {
          const leaveCardItem = await this.leaveCardLedgerDebitService
            .crud()
            .findOneOrNull({ find: { where: { dailyTimeRecordId: { id: dtr.id }, dtrDeductionType: DtrDeductionType.UNDERTIME } } });

          if (leaveCardItem) {
            await this.removeDtrLedgerDebit(leaveCardItem);
          }
        }

        if (noOfUndertimes > 0 && !latesUndertimesNoAttendance.isHalfDay) {
          const leaveCardItem = await this.leaveCardLedgerDebitService
            .crud()
            .findOneOrNull({ find: { where: { dailyTimeRecordId: { id: dtr.id }, dtrDeductionType: DtrDeductionType.UNDERTIME } } });
          let debitValue = 0;
          // a pass slip (app scan) also accounts for leaving early -> only the first deduction stays:
          // pass slip already posted -> drop the DTR undertime; DTR undertime already posted -> keep it (the pass slip skips)
          const passSlipCovers = await this.passSlipCoversDtrTimeOut(employeeDetails.userId, employeeDetails.companyId, dtr.dtrDate);
          if (passSlipCovers && leaveCardItem && (await this.passSlipDebitedOnDate(employeeDetails.userId, dtr.dtrDate)))
            await this.removeDtrLedgerDebit(leaveCardItem);

          if (!passSlipCovers) {
            if (!leaveCardItem) {
              if (latesUndertimesNoAttendance.minutesUndertime > 0) {
                debitValue = latesUndertimesNoAttendance.minutesUndertime / 480;
                await this.addDtrLedgerDebitOnce({
                  dailyTimeRecordId: dtr,
                  debitValue,
                  createdAt: dayjs().toDate(),
                  dtrDeductionType: DtrDeductionType.UNDERTIME,
                });
              }
            }
          }
        }

        if (latesUndertimesNoAttendance.isHalfDay) {
          const leaveCardItem = await this.leaveCardLedgerDebitService
            .crud()
            .findOneOrNull({ find: { where: { dailyTimeRecordId: { id: dtr.id }, dtrDeductionType: DtrDeductionType.HALFDAY } } });
          const debitValue = 0;
          // first deduction wins (see undertime above)
          const passSlipCovers = await this.passSlipCoversDtrTimeOut(employeeDetails.userId, employeeDetails.companyId, dtr.dtrDate);
          if (passSlipCovers && leaveCardItem && (await this.passSlipDebitedOnDate(employeeDetails.userId, dtr.dtrDate)))
            await this.removeDtrLedgerDebit(leaveCardItem);
          if (!passSlipCovers) {
            if (!leaveCardItem) {
              await this.addDtrLedgerDebitOnce({
                dailyTimeRecordId: dtr,
                debitValue: 0.5,
                createdAt: dtr.dtrDate,
                dtrDeductionType: DtrDeductionType.HALFDAY,
              });
            }

            if (latesUndertimesNoAttendance.noOfLates > 0 && !latesUndertimesNoAttendance.isHalfDay && noOfUndertimes === 0) {
              const leaveCardItem = await this.leaveCardLedgerDebitService
                .crud()
                .findOneOrNull({ find: { where: { dailyTimeRecordId: { id: dtr.id }, dtrDeductionType: DtrDeductionType.TARDINESS } } });
              if (!leaveCardItem) {
                await this.addDtrLedgerDebitOnce({
                  dailyTimeRecordId: dtr,
                  debitValue: latesUndertimesNoAttendance.minutesLate / 480,
                  createdAt: dtr.dtrDate,
                  dtrDeductionType: DtrDeductionType.TARDINESS,
                });
              }
            }
          }
        }
      }

      const totalMinutesLate = latesUndertimesNoAttendance.minutesLate;
      //1.2 compute undertimes
      const noOfTimesUndertime = latesUndertimesNoAttendance.noOfUndertimes;
      const totalMinutesUndertime = latesUndertimesNoAttendance.minutesUndertime;
      //1.3 halfday
      const isHalfDay = latesUndertimesNoAttendance.isHalfDay;
      //1.4 no attendance
      const noAttendance = latesUndertimesNoAttendance.noAttendance;
      const suspensionHours = await this.workSuspensionService.getWorkSuspensionBySuspensionDate(dateCurrent);
      const workSuspension = await this.workSuspensionService.getWorkSuspensionMarker(dateCurrent);
      const summary = {
        noOfLates,
        totalMinutesLate,
        noOfTimesUndertime,
        totalMinutesUndertime,
        noAttendance,
        isHalfDay,
      };
      return {
        companyId: data.companyId,
        date: dayjs(data.date).format('YYYY-MM-DD'),
        schedule,
        leaveDateStatus,
        isHoliday,
        isRestDay,
        isOt,
        suspensionHours,
        workSuspension,
        hasPendingDtrCorrection,
        dtrCorrection,
        dtr: { ...dtr, remarks, baseRemarks: dtr.remarks },
        summary,
      };
    } catch (error) {
      const dateCurrent = dayjs(data.date).toDate();
      const employeeDetails = await this.employeeScheduleService.getEmployeeDetailsByCompanyId(data.companyId);
      const schedule = (await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeDetails.userId, dateCurrent)).schedule;
      const currEmployeeDtr = await this.findByCompanyIdAndDate(data.companyId, dayjs(dateCurrent).format('YYYY-MM-DD') as unknown as Date);
      const hasPendingDtrCorrection = currEmployeeDtr ? await this.hasPendingDtrCorrection(currEmployeeDtr.id) : false;
      const suspensionHours = await this.workSuspensionService.getWorkSuspensionBySuspensionDate(dateCurrent);
      const workSuspension = await this.workSuspensionService.getWorkSuspensionMarker(dateCurrent);
      const dtrCorrection = currEmployeeDtr ? await this.getDtrCorrection(currEmployeeDtr.id) : null;
      const restDays = schedule.restDaysNumbers.split(', ');
      const { leaveDateStatus } = (await this.rawQuery(`SELECT get_leave_date_status(?,?) leaveDateStatus;`, [employeeDetails.userId, data.date]))[0];

      const day = dayjs(data.date).format('d');

      const isRestDay: boolean = restDays.includes(day) ? true : false;

      const { remarks } = (
        await this.rawQuery(`SELECT get_dtr_remarks(?,?,?) remarks;`, [
          employeeDetails.userId,
          dayjs(dateCurrent).format('YYYY-MM-DD'),
          employeeDetails.companyId,
        ])
      )[0];

      const isHoliday = await this.holidayService.isHoliday(data.date);
      let noAttendance = 1;
      if ((remarks !== null && remarks !== '') || dayjs(dateCurrent).isAfter(dayjs())) {
        noAttendance = 0;
      }
      return {
        //fetch day if may leave, holiday, pass slip
        schedule,
        leaveDateStatus,
        isHoliday,
        isRestDay,
        hasPendingDtrCorrection,
        dtrCorrection,
        suspensionHours,
        workSuspension,
        dtr: {
          companyId: null,
          createdAt: null,
          deletedAt: null,
          dtrDate: null,
          // the DTR row may exist without time logs (e.g. only a remark): its id and own remark are needed to edit it
          id: currEmployeeDtr?.id ?? null,
          lunchIn: null,
          lunchOut: null,
          timeIn: null,
          timeOut: null,
          updatedAt: null,
          remarks,
          // the remark HR typed (not the computed one: rest day, leave, holiday ...)
          baseRemarks: currEmployeeDtr?.remarks ?? '',
        },
        summary: {
          noOfLates: null,
          totalMinutesLate: null,
          noOfTimesUndertime: null,
          totalMinutesUndertime: null,
          noAttendance,
          isHalfDay: false,
        },
      };
    }
  }

  /**
   * Insert a DTR row; when another request inserted the same employee + day at the same moment, the unique
   * key (company_id_fk, dtr_date for 2026 onward) rejects this insert and the existing row is returned
   * instead of failing the request. Prevents duplicate DTR rows (and the duplicate deductions they caused).
   */
  async createDtrOnce(options: { dto: Partial<DailyTimeRecord> | Record<string, unknown>; onError?: (error: unknown) => Error }) {
    try {
      return await this.crudService.create({ dto: options.dto as DailyTimeRecord });
    } catch (error) {
      const dto = options.dto as { companyId?: string; dtrDate?: Date | string };
      if (dto?.companyId && dto?.dtrDate) {
        const existing = await this.findByCompanyIdAndDate(dto.companyId, dayjs(dto.dtrDate).format('YYYY-MM-DD') as unknown as Date);
        if (existing) return existing;
      }
      throw options.onError ? options.onError(error) : error;
    }
  }

  /**
   * Lates / undertime / half day of one saved DTR day, computed exactly like the employee's DTR page summary
   * (getLatesUndertimesNoAttendancePerDay), without re-reading the biometrics. Used by the Report on Attendance.
   * Returns null when there is no DTR row or no schedule for the day.
   */
  async getDaySummaryForReport(companyId: string, employeeId: string, dtrDate: string) {
    const date = dayjs(dtrDate).toDate();
    const dtr = await this.findByCompanyIdAndDate(companyId, dayjs(dtrDate).format('YYYY-MM-DD') as unknown as Date);
    if (!dtr) return null;
    const { schedule } = (await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, date)) as { schedule: EmployeeScheduleType };
    if (!schedule || !schedule.timeIn || !schedule.timeOut) return null;
    return await this.getLatesUndertimesNoAttendancePerDay(dtr, schedule, employeeId);
  }

  private async findByCompanyIdAndDate(companyId: string, dtrDate: Date) {
    const findResult = await this.crud().findOneOrNull({
      find: { where: { companyId, dtrDate } },
    });
    return findResult;
  }

  async updateDtr(currEmployeeDtr: DailyTimeRecord, ivmsEntry: IvmsEntry[], schedule: EmployeeScheduleType) {
    // no face scans that day (or no schedule): nothing to recompute
    if (!ivmsEntry || ivmsEntry.length === 0 || !schedule?.shift) return;
    /* observe uncomment condition if there are unforeseen unexpected results */
    //const { isIncompleteDtr } = (await this.rawQuery(`SELECT is_incomplete_dtr(?) isIncompleteDtr;`, [currEmployeeDtr.id]))[0];
    //if (parseInt(isIncompleteDtr) === 1) {
    switch (schedule.shift) {
      case 'day':
        if (schedule.withLunch === true) {
          return await this.updateRegularMorningDtr(currEmployeeDtr, ivmsEntry, schedule);
        } else {
          return await this.updateRegularWithOutLunch(currEmployeeDtr, ivmsEntry, schedule);
        }
      case 'night':
        return await this.updateNightScheduleDtr(currEmployeeDtr.companyId, ivmsEntry, schedule);
      default:
        break;
    }
    //}
  }
  //
  async updateRegularWithOutLunch(currEmployeeDtr: DailyTimeRecord, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _timeOut = null;
    const { timeIn, timeOut } = schedule;

    const timeOutAmOrPm = dayjs(ivmsEntry[0].date + ' ' + timeOut).format('A');
    const timeInAmOrPm = dayjs(ivmsEntry[0].date + ' ' + timeIn).format('A');

    const sortingSuspension = await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule);
    const suspensionHours = sortingSuspension.suspensionHours;
    const workSuspensionStart = dayjs(sortingSuspension.workSuspensionStart);
    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time, ...rest } = ivmsEntryItem;
        if (idx === 0) {
          //check mo kung umaga nag in
          if (
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn)) ||
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn).add(4, 'hours'))
          ) {
            _timeIn = time;
          } else {
            //baka halfday lang siya
            if (
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) &&
              (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn).add(6.5, 'hours')) ||
                dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeIn).add(6.5, 'hours')))
            ) {
              _timeIn = time;
            } else {
              if (
                dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')) &&
                dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours === 0 ? 2 : suspensionHours, 'hour'))
              ) {
                _timeOut = time;
              }
            }
          }
        } else {
          if (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))) {
            if (_timeIn === null) _timeIn = time;
            else {
              if (timeOutAmOrPm === 'PM' && timeInAmOrPm === 'PM') {
                //
                //6am < 1pm? y
                //
                _timeIn = time;
              }
            }
          }
          if (
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')) &&
            dayjs(currEmployeeDtr.dtrDate + ' ' + time).isAfter(
              dayjs(suspensionHours === 0 ? currEmployeeDtr.dtrDate + ' ' + timeOut : workSuspensionStart).subtract(
                suspensionHours === 0 ? 5 : suspensionHours,
                'hour'
              )
            )
          ) {
            _timeOut = time;
          }
        }
      })
    );
    return await this.createDtrOnce({
      dto: {
        id: currEmployeeDtr.id,
        companyId: currEmployeeDtr.companyId,
        dtrDate: ivmsEntry[0].date,
        scheduleId: schedule,
        timeIn: _timeIn,
        timeOut: _timeOut,
      },
      onError: () => new InternalServerErrorException(),
    });
  }

  async updateFrontlineScheduleShiftB(currEmployeeDtr: DailyTimeRecord, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn;
    let _timeOut;
    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;
    const { timeIn, timeOut } = schedule;
    //const workSuspensionStart = dayjs(await this.workSuspensionService.getWorkSuspensionStart(schedule.timeOut, 'cu'));

    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time, ...rest } = ivmsEntryItem;
        if (idx === 0) {
          //check if buntag or hapon nag in
          if (
            (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn)) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeIn))) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
          ) {
            _timeIn = time;
          }
        } else {
          if (
            dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeIn)) &&
            (dayjs().isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')))
          ) {
            _timeOut = time;
          }
        }
      })
    );

    return await this.createDtrOnce({
      dto: {
        id: currEmployeeDtr.id,
        companyId: currEmployeeDtr.companyId,
        dtrDate: ivmsEntry[0].date,
        scheduleId: schedule,
        timeIn: _timeIn,
        timeOut: _timeOut,
      },
    });
  }

  async updateRegularMorningDtr(currEmployeeDtr: DailyTimeRecord, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _lunchOut = null;
    let _lunchIn = null;
    let _timeOut = null;
    const { timeIn, timeOut, lunchOut, lunchIn } = schedule;
    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;

    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time, ...rest } = ivmsEntryItem;
        if (idx === 0) {
          //check mo kung umaga nag in
          if (
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn)) ||
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + lunchOut))
          ) {
            _timeIn = time;
          } else {
            //baka halfday lang siya
            //_lunchIn = lunchIn;
            if (
              (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchIn)) ||
                dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchIn))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
            ) {
              if (suspensionHours >= 4) _timeOut = time;
              else _lunchIn = time;
            }

            if (
              (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchOut)) ||
                dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchOut))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + lunchIn)) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
            ) {
              if (suspensionHours >= 4) _timeOut = time;
              else _lunchOut = time;
            }
            if (
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')) &&
              dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours === 0 ? 2 : suspensionHours, 'hour'))
            ) {
              _timeOut = time;
            }
          }
        } else {
          //baka timeout or lunchout or lunchin
          if (
            (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchOut)) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchOut))) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + lunchIn)) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
          ) {
            if (suspensionHours >= 4) _timeOut = time;
            else _lunchOut = time;
          }

          if (
            idx !== ivmsEntry.length - 1 &&
            (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchIn)) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchIn))) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
            //dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut))
          ) {
            if (suspensionHours >= 4) _timeOut = time;
            else if (_lunchIn === null) _lunchIn = time;
          }

          if (
            (idx === ivmsEntry.length - 1 && dayjs('2023-01-01 ' + time).isAfter('2023-01-01 13:00:59')) ||
            ((dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) ||
              dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')))
          ) {
            _timeOut = time;
          }

          if (
            (_timeIn && _lunchOut && _lunchIn && idx === ivmsEntry.length - 1 && dayjs('2023-01-01 ' + time).isAfter('2023-01-01 13:00:59')) ||
            ((dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) ||
              dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')))
          ) {
            _timeOut = time;
          }
        }
      })
    );

    return await this.createDtrOnce({
      dto: {
        id: currEmployeeDtr.id,
        companyId: currEmployeeDtr.companyId,
        dtrDate: ivmsEntry[0].date,
        scheduleId: schedule,
        timeIn: _timeIn,
        timeOut: _timeOut,
        lunchIn: _lunchIn,
        lunchOut: _lunchOut,
      },
    });
  }

  async saveDtr(companyId: string, ivmsEntry: IvmsEntry[], schedule: EmployeeScheduleType) {
    switch (schedule.shift) {
      case 'day':
        if (schedule.withLunch) {
          return await this.addRegularMorningDtr(companyId, ivmsEntry, schedule);
        } else return await this.addRegularWithOutLunch(companyId, ivmsEntry, schedule);
      case 'night':
        return await this.addNightScheduleDtr(companyId, ivmsEntry, schedule);
      default:
        break;
    }
  }

  //#region add functionalities for different kinds of schedule
  async addRegularWithOutLunch(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _timeOut = null;
    const sortingSuspension = await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule);
    const suspensionHours = sortingSuspension.suspensionHours;
    const workSuspensionStart = dayjs(sortingSuspension.workSuspensionStart);

    const { timeIn, timeOut } = schedule;
    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time, ...rest } = ivmsEntryItem;
        if (idx === 0) {
          //check mo kung umaga nag in
          if (
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn)) ||
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn).add(4, 'hours'))
          ) {
            _timeIn = time;
          } else {
            //baka halfday lang siya
            if (
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) &&
              (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn).add(6.5, 'hours')) ||
                dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeIn).add(6.5, 'hours')))
            ) {
              _timeIn = time;
            } else {
              if (
                dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')) &&
                dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours === 0 ? 2 : suspensionHours, 'hour'))
              ) {
                _timeOut = time;
              }
            }
          }
        } else {
          if (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))) {
            if (_timeIn === null) _timeIn = time;
          }

          if (
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')) &&
            dayjs(ivmsEntry[0].date + ' ' + time).isAfter(
              dayjs(suspensionHours === 0 ? ivmsEntry[0].date + ' ' + timeOut : workSuspensionStart).subtract(
                suspensionHours === 0 ? 5 : suspensionHours,
                'hour'
              )
            )
          ) {
            _timeOut = time;
          }
        }
      })
    );
    return await this.createDtrOnce({
      dto: {
        companyId,
        dtrDate: ivmsEntry[0].date,
        scheduleId: schedule,
        timeIn: _timeIn,
        timeOut: _timeOut,
      },
      onError: () => new InternalServerErrorException(),
    });
  }
  //#region add functionalities for different kinds of schedule
  async addNightScheduleDtr(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _timeOut = null;
    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;
    const { timeIn, timeOut } = schedule;
    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time } = ivmsEntryItem;
        const scheduleTimeIn = dayjs(ivmsEntry[0].date + ' ' + timeIn).add(1, 'day');
        const scheduleTimeOut = dayjs(ivmsEntry[0].date + ' ' + timeOut)
          .add(1, 'day')
          .subtract(suspensionHours, 'hour');
        const currentIvmsDateTime = dayjs(ivmsEntry[0].date + ' ' + time);
        const timeOfDay = dayjs(ivmsEntry[0].date + ' ' + time).format('A');

        if ((timeOfDay === 'PM' && currentIvmsDateTime.isBefore(scheduleTimeOut)) || currentIvmsDateTime.isAfter(scheduleTimeIn)) {
          if (_timeIn === null) {
            _timeIn = time;
          }
        } else {
          //this is a time out for yesterday if it is night schedule
          _timeOut = time;
        }
      })
    );
    await this.createDtrOnce({ dto: { companyId, timeIn: _timeIn, scheduleId: schedule, dtrDate: ivmsEntry[0].date } });

    //insert or update sa kagahapon na sched (out)

    const yesterday = dayjs(ivmsEntry[0].date).subtract(1, 'day');
    const yesterdayDtr = await this.crudService.findOneOrNull({
      find: { where: { companyId, dtrDate: yesterday.toDate() } },
      onError: (error) => new InternalServerErrorException(error),
    });

    //check yesterday's schedule if night shift;
    const employeeId = await this.employeeService.getEmployeeIdByCompanyId(companyId);
    const employeeShift = (await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, yesterday.toDate())).schedule.shift;

    if (employeeShift === 'night') {
      if (yesterdayDtr !== null)
        await this.createDtrOnce({
          dto: { companyId, timeOut: _timeOut, dtrDate: yesterday.toDate(), id: yesterdayDtr.id },
          onError: (error) => new InternalServerErrorException(error),
        });
      else
        await this.createDtrOnce({
          dto: { companyId, timeOut: _timeOut, dtrDate: yesterday.toDate() },
          onError: (error) => new InternalServerErrorException(error),
        });
    }
    return '';
  }

  async updateNightScheduleDtr(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _timeOut = null;

    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;

    const ivmsEntryTomorrow = (await this.client.call<string, { companyId: string; date: Date }, IvmsEntry[]>({
      action: 'send',
      payload: { companyId: companyId.replace('-', ''), date: dayjs(dayjs(ivmsEntry[0].date).format('YYYY-MM-DD')).add(1, 'day').toDate() },
      pattern: 'get_dtr_by_company_id_and_date',
      onError: (error) => {
        throw new NotFoundException(error);
      },
    })) as IvmsEntry[];

    const { timeIn, timeOut } = schedule;
    //for current day
    let prevIvmsDateTime = null;
    await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time } = ivmsEntryItem;
        const scheduleTimeIn = dayjs(ivmsEntry[0].date + ' ' + timeIn).add(1, 'day');
        const scheduleTimeOut = dayjs(ivmsEntry[0].date + ' ' + timeOut)
          .add(1, 'day')
          .subtract(suspensionHours, 'hour');
        const currentIvmsDateTime = dayjs(ivmsEntry[0].date + ' ' + time);
        const timeOfDay = dayjs(ivmsEntry[0].date + ' ' + time).format('A');

        if ((timeOfDay === 'PM' && currentIvmsDateTime.isBefore(scheduleTimeOut)) || currentIvmsDateTime.isAfter(scheduleTimeIn)) {
          if (_timeIn === null) {
            _timeIn = time;
          }
          if (idx > 0 && prevIvmsDateTime.diff(currentIvmsDateTime) >= 3600000) {
            _timeOut = time;
          }
        }
        prevIvmsDateTime = currentIvmsDateTime;
      })
    );

    //timeout (silip next day morning kay nagtabok ug adlaw)
    //result for tomorrow
    await Promise.all(
      ivmsEntryTomorrow.map(async (ivmsEntryItem) => {
        const { time } = ivmsEntryItem;
        const timeScan = dayjs(ivmsEntryItem.date + ' ' + time);
        const timeOutSchedule = dayjs(ivmsEntryItem.date + ' ' + timeOut);
        const timeScanTimeOfDay = timeScan.format('A');
        if (
          timeScan.isAfter(timeOutSchedule.subtract(suspensionHours, 'hour')) ||
          timeScan.isSame(timeOutSchedule.subtract(suspensionHours, 'hour'))
        ) {
          const employeeId = await this.employeeService.getEmployeeIdByCompanyId(companyId);
          const employeeShift = (
            await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, dayjs(ivmsEntryItem.date).subtract(1, 'day').toDate())
          ).schedule.shift;
          console.log(employeeShift);
          if (employeeShift === 'night') {
            if (timeScanTimeOfDay === 'AM') _timeOut = time;
          }
        }
      })
    );

    //get DTR ID for today
    const dtrId = await this.crudService.findOneOrNull({
      find: { where: { companyId, dtrDate: ivmsEntry[0].date } },
      onError: (error) => new InternalServerErrorException(error),
    });

    //update DTR ID for today
    const result = await this.createDtrOnce({
      dto: { companyId, timeIn: _timeIn, timeOut: _timeOut, dtrDate: ivmsEntry[0].date, id: dtrId.id },
      onError: (error) => new InternalServerErrorException(error),
    });
    return result;
  }

  /**
   * @deprecated The method should not be used
   */
  async addNightScheduleDtrOld(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _timeOut = null;

    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;

    const { timeIn, timeOut } = schedule;
    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time } = ivmsEntryItem;
        if (
          dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 11:59:59')) &&
          (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-02 ' + timeOut).subtract(suspensionHours, 'hour')) ||
            dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeIn)))
        ) {
          if (_timeIn === null) {
            _timeIn = time;
          }
        } else {
          //out sa previous day
          _timeOut = time;
        }
      })
    );
    //insert sa karon na (in)
    await this.createDtrOnce({ dto: { companyId, timeIn: _timeIn, scheduleId: schedule, dtrDate: ivmsEntry[0].date } });
    //insert or update sa kagahapon na sched (out)
    //what if kagahapon lahi iyang schedule?
    const yesterday = dayjs(ivmsEntry[0].date).subtract(1, 'day');
    const yesterdayDtr = await this.crudService.findOneOrNull({
      find: { where: { companyId, dtrDate: yesterday.toDate() } },
      onError: (error) => new InternalServerErrorException(error),
    });

    if (yesterdayDtr !== null)
      await this.createDtrOnce({
        dto: { companyId, timeOut: _timeOut, dtrDate: yesterday.toDate(), id: yesterdayDtr.id },
        onError: (error) => new InternalServerErrorException(error),
      });
    else
      await this.createDtrOnce({
        dto: { companyId, timeOut: _timeOut, dtrDate: yesterday.toDate() },
        onError: (error) => new InternalServerErrorException(error),
      });
    return '';
  }

  /**
   * @deprecated The method should not be used
   */
  async updateNightScheduleDtrOld(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _timeOut = null;

    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;

    const ivmsEntryTomorrow = (await this.client.call<string, { companyId: string; date: Date }, IvmsEntry[]>({
      action: 'send',
      payload: { companyId: companyId.replace('-', ''), date: dayjs(dayjs(ivmsEntry[0].date).format('YYYY-MM-DD')).add(1, 'day').toDate() },
      pattern: 'get_dtr_by_company_id_and_date',
      onError: (error) => {
        throw new NotFoundException(error);
      },
    })) as IvmsEntry[];

    const { timeIn, timeOut } = schedule;
    const resultToday = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time } = ivmsEntryItem;
        if (
          dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 11:59:59')) &&
          (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-02 ' + timeOut).subtract(suspensionHours, 'hour')) ||
            dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeIn)))
        ) {
          if (_timeIn === null) {
            _timeIn = time;
          }
        } else {
          //out sa previous day
          _timeOut = time;
        }
      })
    );

    //timeout (silip next day morning kay nagtabok ug adlaw)
    const resultTomorrow = await Promise.all(
      ivmsEntryTomorrow.map(async (ivmsEntryItem, idx) => {
        const { time } = ivmsEntryItem;
        const timeScan = dayjs('2023-01-01 ' + time);
        const timeOutSchedule = dayjs('2023-01-01 ' + timeOut);
        if (
          timeScan.isAfter(timeOutSchedule.subtract(suspensionHours, 'hour')) ||
          timeScan.isSame(timeOutSchedule.subtract(suspensionHours, 'hour'))
        ) {
          if (_timeOut === null) _timeOut = time;
        }
      })
    );

    const dtrId = await this.crudService.findOneOrNull({
      find: { where: { companyId, dtrDate: ivmsEntry[0].date } },
      onError: (error) => new InternalServerErrorException(error),
    });

    const result = await this.createDtrOnce({
      dto: { companyId, timeIn: _timeIn, timeOut: _timeOut, dtrDate: ivmsEntry[0].date, id: dtrId.id },
      onError: (error) => new InternalServerErrorException(error),
    });
    return result;
  }

  async addFrontlineShiftBDtr(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn;
    let _timeOut;

    const { timeIn, timeOut } = schedule;
    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;
    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time, ...rest } = ivmsEntryItem;
        if (idx === 0) {
          //check if buntag or hapon nag in
          if (
            (dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn)) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeIn))) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
          ) {
            _timeIn = time;
          }
        } else {
          if (
            dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeIn)) &&
            (dayjs().isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')))
          ) {
            _timeOut = time;
          }
        }
      })
    );

    return await this.createDtrOnce({
      dto: {
        companyId,
        dtrDate: ivmsEntry[0].date,
        scheduleId: schedule,
        timeIn: _timeIn,
        timeOut: _timeOut,
      },
    });
  }

  async addRegularMorningDtr(companyId: string, ivmsEntry: IvmsEntry[], schedule: any) {
    let _timeIn = null;
    let _lunchOut = null;
    let _lunchIn = null;
    let _timeOut = null;

    const suspensionHours = (await this.workSuspensionService.getSortingSuspension(ivmsEntry[0].date, schedule)).suspensionHours;

    const { timeIn, timeOut, lunchOut, lunchIn } = schedule;
    const result = await Promise.all(
      ivmsEntry.map(async (ivmsEntryItem, idx) => {
        const { time, ...rest } = ivmsEntryItem;
        if (idx === 0) {
          if (
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeIn)) ||
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + lunchOut))
          ) {
            _timeIn = time;
          } else {
            //baka halfday lang siya
            if (
              (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchIn)) ||
                dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchIn))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
            ) {
              _lunchIn = time;
            }

            if (
              (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchOut)) ||
                dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchOut))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + lunchIn)) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
            ) {
              _lunchOut = time;
            }

            if (
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')) &&
              dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours === 0 ? 2 : suspensionHours, 'hour'))
            ) {
              _timeOut = time;
            }
          }
        } else {
          //baka timeout or lunchout or lunchin
          if (
            (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchOut)) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchOut))) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + lunchIn)) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
          ) {
            if (suspensionHours >= 4) _timeOut = time;
            else _lunchOut = time;
          }
          if (
            idx !== ivmsEntry.length - 1 &&
            (dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + lunchIn)) ||
              dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + lunchIn))) &&
            dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))
          ) {
            if (suspensionHours >= 4) _timeOut = time;
            else if (_lunchIn === null) _lunchIn = time;
          }
          if (
            (idx === ivmsEntry.length - 1 &&
              dayjs('2023-01-01 ' + time).isAfter('2023-01-01 13:00:59') &&
              (dayjs().isAfter(dayjs(dayjs().format('YYYY-MM-DD ') + time)) || dayjs().isSame(dayjs(dayjs().format('YYYY-MM-DD ') + time)))) ||
            ((dayjs('2023-01-01 ' + time).isSame(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour')) ||
              dayjs('2023-01-01 ' + time).isAfter(dayjs('2023-01-01 ' + timeOut).subtract(suspensionHours, 'hour'))) &&
              dayjs('2023-01-01 ' + time).isBefore(dayjs('2023-01-01 23:59:59')))
          ) {
            _timeOut = time;
          }
        }
      })
    );
    return await this.createDtrOnce({
      dto: {
        companyId,
        dtrDate: ivmsEntry[0].date,
        scheduleId: schedule,
        timeIn: _timeIn,
        timeOut: _timeOut,
        lunchIn: _lunchIn,
        lunchOut: _lunchOut,
      },
      onError: () => new InternalServerErrorException(),
    });
  }
  //#endregion
  async updateEmployeeDTR(dailyTimeRecordDto: UpdateDailyTimeRecordDto) {
    const { dtrDate, companyId, ...rest } = dailyTimeRecordDto;
    const employeeId = (await this.employeeService.getEmployeeDetailsByCompanyId(companyId)).userId;
    const schedule = await this.employeeScheduleService.getEmployeeScheduleByDtrDate(employeeId, dtrDate);

    if (schedule.schedule.withLunch === 'true' || schedule.schedule.withLunch === true) {
      if (rest.lunchIn === null && rest.lunchOut === null && rest.timeIn === null && rest.timeOut === null) {
        throw new HttpException('Please fill out time scans completely', 406);
      }
    }

    const countDtrRecord = (
      await this.rawQuery(`SELECT count(daily_time_record_id) countDtrRecord FROM daily_time_record WHERE company_id_fk = ? AND dtr_date = ?`, [
        companyId,
        dtrDate,
      ])
    )[0].countDtrRecord;

    if (countDtrRecord !== '0') {
      const updateResult = await this.crud().update({
        dto: { ...rest, hasCorrection: true },
        updateBy: { companyId, dtrDate },
        onError: () => {
          return new InternalServerErrorException();
        },
      });
      if (updateResult.affected > 0) return dailyTimeRecordDto;
      else {
        throw new HttpException('No attendance found on this date', HttpStatus.NOT_ACCEPTABLE);
      }
    } else {
      return await this.createDtrOnce({
        dto: dailyTimeRecordDto,
        onError: () => {
          return new InternalServerErrorException();
        },
      });
    }
  }

  /** True if an app-scanned pass slip already accounts for the employee leaving early that day. */
  private async passSlipCoversDtrTimeOut(employeeId: string, companyId: string, dtrDate: Date | string) {
    const { passSlipCount } = (
      await this.rawQuery(PASS_SLIP_COVERS_DTR_TIME_OUT_SQL, [
        companyId,
        employeeId,
        dayjs(dtrDate).format('YYYY-MM-DD'),
        dayjs(dtrDate).format('YYYY-MM-DD'),
      ])
    )[0];
    return Number(passSlipCount) > 0;
  }

  /**
   * Insert a DTR debit (tardiness / undertime / half day) only if the employee has none of that type for the
   * day yet, on ANY DTR row of the day. Duplicate DTR rows for the same day, or two overlapping runs, used to
   * deduct the same tardiness twice (229 days in 2026).
   */
  private async addDtrLedgerDebitOnce(debit: {
    dailyTimeRecordId: DailyTimeRecord;
    debitValue: number;
    createdAt: Date;
    dtrDeductionType: DtrDeductionType;
  }) {
    const { companyId, dtrDate } = debit.dailyTimeRecordId;
    // only permanent / casual personnel are charged, based on the appointment ON THE DTR DATE (not today's)
    if (!(await this.isChargeableOnDate(companyId, dtrDate))) return null;
    const { n } = (
      await this.rawQuery(
        `SELECT COUNT(*) n FROM leave_card_ledger_debit l
           INNER JOIN daily_time_record d ON d.daily_time_record_id = l.daily_time_record_id_fk
          WHERE d.company_id_fk = ? AND d.dtr_date = ? AND l.dtr_deduction_type = ?;`,
        [companyId, dayjs(dtrDate).format('YYYY-MM-DD'), debit.dtrDeductionType]
      )
    )[0];
    if (Number(n) > 0) return null;
    try {
      return await this.leaveCardLedgerDebitService.addLeaveCardLedgerDebit(debit);
    } catch (error) {
      // a simultaneous request posted the same deduction; the unique key keeps one
      const { n: after } = (
        await this.rawQuery(`SELECT COUNT(*) n FROM leave_card_ledger_debit WHERE daily_time_record_id_fk = ? AND dtr_deduction_type = ?;`, [
          debit.dailyTimeRecordId.id,
          debit.dtrDeductionType,
        ])
      )[0];
      if (Number(after) > 0) return null;
      throw error;
    }
  }

  /**
   * Whether a DTR deduction may be posted for the employee on this date. Not chargeable when:
   *  - the date is before the employee's leave ledger starts (first leave credit), e.g. a job order later
   *    promoted to casual/permanent opening a month when he/she was still a job order;
   *  - the NOSI/NOSA record in effect on the date is not permanent/casual (job order, contract of service, inactive);
   *  - there is no NOSI/NOSA record yet on the date and the employee's first record is not permanent/casual.
   * If the employee's NOSI/NOSA history starts later with a permanent/casual record (records encoded late), the
   * deduction is allowed as before.
   */
  async isChargeableOnDate(companyId: string, dtrDate: Date | string): Promise<boolean> {
    const hrms = process.env.HRMS_DB_NAME;
    const date = dayjs(dtrDate).format('YYYY-MM-DD');
    const rows = (await this.rawQuery(
      `SELECT
         (SELECT MIN(lce.credit_date) FROM leave_credit_earnings lce
           WHERE lce.employee_id_fk = emp._id AND lce.deleted_at IS NULL) firstCredit,
         (SELECT IF(n.status = 'inactive', 'inactive', pp.nature_of_appointment)
            FROM ${hrms}nosi_nosa n LEFT JOIN ${hrms}plantilla_positions pp ON pp._id = n.position_id_fk
           WHERE n.employee_id_fk = emp._id AND n.effectivity_date <= ?
           ORDER BY n.effectivity_date DESC, n.created_at DESC LIMIT 1) appointmentOnDate,
         (SELECT IF(n.status = 'inactive', 'inactive', pp.nature_of_appointment)
            FROM ${hrms}nosi_nosa n LEFT JOIN ${hrms}plantilla_positions pp ON pp._id = n.position_id_fk
           WHERE n.employee_id_fk = emp._id
           ORDER BY n.effectivity_date ASC, n.created_at ASC LIMIT 1) firstAppointment
       FROM ${hrms}employees emp WHERE emp.company_id = ? LIMIT 1;`,
      [date, companyId]
    )) as { firstCredit: string | Date | null; appointmentOnDate: string | null; firstAppointment: string | null }[];
    if (rows.length === 0) return true;
    const { firstCredit, appointmentOnDate, firstAppointment } = rows[0];
    const chargeable = (appointment: string | null) => appointment === 'permanent' || appointment === 'casual';
    if (firstCredit !== null && date < dayjs(firstCredit).format('YYYY-MM-DD')) return false;
    if (appointmentOnDate !== null) return chargeable(appointmentOnDate);
    return firstAppointment === null || chargeable(firstAppointment);
  }

  /** True when a pass slip of this employee on this date already has a leave ledger debit. */
  private async passSlipDebitedOnDate(employeeId: string, dtrDate: Date | string) {
    const date = dayjs(dtrDate).format('YYYY-MM-DD');
    const { passSlipCount } = (await this.rawQuery(PASS_SLIP_DEBITED_ON_DATE_SQL, [employeeId, date, date]))[0];
    return Number(passSlipCount) > 0;
  }

  /** Remove a DTR-based ledger debit (and its leave credit deduction, if any) without crashing on unloaded relations. */
  private async removeDtrLedgerDebit(leaveCardItem: { id: string }) {
    const row = (await this.rawQuery(`SELECT leave_credit_deductions_id_fk lcdId FROM leave_card_ledger_debit WHERE leave_card_ledger_id = ?;`, [
      leaveCardItem.id,
    ])) as { lcdId: string | null }[];
    await this.leaveCardLedgerDebitService.crud().delete({ deleteBy: { id: leaveCardItem.id }, softDelete: false });
    if (row.length > 0 && row[0].lcdId) await this.leaveCreditDeductionsService.crud().delete({ deleteBy: { id: row[0].lcdId } });
  }

  @Cron('0 59 23 * * 0-6')
  @ExclusiveJob('dtr:addDTRToLedger')
  async addDTRToLedger() {
    const employees = (await this.employeeService.getAllPermanentEmployeeIds()) as { employeeId: string; companyId: string }[];

    const ledger = await Promise.all(
      employees.map(async (employee) => {
        const now = dayjs();
        const { companyId } = employee;
        const data = { companyId, date: dayjs(now.format('YYYY-MM-DD')).toDate() };
        await this.getDtrByCompanyIdAndDay(data);
      })
    );
    console.log('CRON Job for DTR Ledger');
  }

  async hasPendingDtrCorrection(dtrId: string) {
    const hasPendingDtrCorrection = (
      await this.rawQuery(
        `SELECT IF(count(distinct daily_time_record_id_fk)>0,true,false) hasPendingDtrCorrection 
            FROM dtr_correction 
         WHERE daily_time_record_id_fk = ? AND status='for approval'`,
        [dtrId]
      )
    )[0].hasPendingDtrCorrection;
    return hasPendingDtrCorrection === '0' ? false : true;
  }

  async getDtrCorrection(dtrId: string) {
    const dtrCorrection = (
      await this.rawQuery(
        `SELECT dtr_correction_id id, time_in timeIn, lunch_out lunchOut, lunch_in lunchIn,time_out timeOut, status,remarks FROM dtr_correction WHERE daily_time_record_id_fk = ? ORDER BY created_at DESC LIMIT 1`,
        [dtrId]
      )
    )[0] as DtrCorrection;
    return dtrCorrection;
  }

  async addDtrRemarksPerEmployee(createDtrRemarksDto: CreateDtrRemarksDto) {
    const { companyId, dtrDates, remarks } = createDtrRemarksDto;
    if (!companyId || !Array.isArray(dtrDates) || dtrDates.length === 0) throw new HttpException('Select the dates for the remarks.', HttpStatus.BAD_REQUEST);

    // one date after another: the same date twice must not create two DTR rows
    const dtrRemarks = [];
    for (const date of [...new Set(dtrDates.map((d) => dayjs(d).format('YYYY-MM-DD')))])
      dtrRemarks.push(await this.setDtrRemarks(companyId, date, remarks));
    return dtrRemarks;
  }

  /**
   * remark of one day: updates the DTR row of the day, or creates it (days without time logs have no row yet).
   * An empty remark clears it (NULL); no row is created just to clear.
   */
  private async setDtrRemarks(companyId: string, dtrDate: string, remarksInput: string | null) {
    const remarks = this.cleanRemarks(remarksInput);
    const existing = await this.crud().findOneOrNull({ find: { select: { id: true }, where: { dtrDate: dtrDate as unknown as Date, companyId } } });
    if (existing) {
      await this.crud().update({ dto: { remarks }, updateBy: { id: existing.id } });
      return { companyId, id: existing.id, dtrDate, remarks };
    }
    if (remarks === null) return { companyId, id: null, dtrDate, remarks };
    const created = (await this.createDtrOnce({ dto: { companyId, dtrDate, remarks } })) as { id?: string };
    return { companyId, id: created?.id, dtrDate, remarks };
  }

  /** edit the remark of one day: by DTR id, or by company id + date when the day has no DTR row yet */
  async updateDtrRemarksPerEmployeePerDay(updateDtrRemarksDto: UpdateDtrRemarksDto) {
    const { dtrId, companyId, dtrDate } = updateDtrRemarksDto;
    const remarks = this.cleanRemarks(updateDtrRemarksDto.remarks);
    if (dtrId) {
      const result = await this.crud().update({ dto: { remarks }, updateBy: { id: dtrId } });
      if (result.affected > 0) return { dtrId, remarks };
    }
    if (!companyId || !dtrDate) throw new HttpException('DTR of the day not found.', HttpStatus.NOT_FOUND);
    const saved = await this.setDtrRemarks(companyId, dayjs(dtrDate).format('YYYY-MM-DD'), remarks);
    return { dtrId: saved.id, remarks };
  }

  /** blank remark = no remark (NULL) */
  private cleanRemarks(remarks: string | null | undefined) {
    const text = typeof remarks === 'string' ? remarks.trim() : '';
    return text === '' ? null : text;
  }

}
