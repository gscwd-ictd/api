import { CreateScheduleDto, UpdateScheduleDto } from '@gscwd-api/models';
import { ScheduleBase } from '@gscwd-api/utils';
import { Body, Controller, Delete, Get, Param, Post, Put, Query , Patch } from '@nestjs/common';
import { GroupScheduleType } from '../../schedule-sheet/misc/schedule-sheet.types';
import { ScheduleService } from './schedule.service';

@Controller({ version: '1', path: 'schedules' })
export class ScheduleController {
  constructor(private readonly scheduleService: ScheduleService) {}

  @Post()
  async addSchedule(@Body() scheduleDto: CreateScheduleDto) {
    return await this.scheduleService.addSchedule(scheduleDto);
  }

  @Get()
  async getSchedules(@Query('base') scheduleBase: ScheduleBase, @Query('include_deleted') includeDeleted?: string) {
    return await this.scheduleService.getSchedules(scheduleBase, includeDeleted === 'true');
  }

  @Get('/dropdown')
  async getSchedulesDropDown() {
    return await this.scheduleService.getSchedulesDropDown();
  }

  @Get(':schedule_id')
  async getSchedule(@Param('schedule_id') scheduleId: string) {
    return await this.scheduleService.getScheduleById(scheduleId);
  }

  @Put()
  async updateSchedule(@Body() updateScheduleDto: UpdateScheduleDto) {
    return await this.scheduleService.updateSchedule(updateScheduleDto);
  }

  @Patch(':schedule_id/restore')
  async restoreSchedule(@Param('schedule_id') scheduleId: string) {
    return await this.scheduleService.restoreSchedule(scheduleId);
  }

  @Delete(':schedule_id')
  async deleteSchedule(@Param('schedule_id') scheduleId: string) {
    return await this.scheduleService.deleteSchedule(scheduleId);
  }

  @Delete('')
  async deleteGroupSchedule(@Body() groupSchedule: GroupScheduleType) {
    return await this.scheduleService.deleteGroupSchedule(groupSchedule);
  }
}
