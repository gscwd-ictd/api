import { CreateCustomGroupMembersDto, CreateCustomGroupsDto, UpdateCustomGroupsDto } from '@gscwd-api/models';
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { CustomGroupsService } from './custom-groups.service';
import { ScheduleBase } from '@gscwd-api/utils';

const sessionUser = (req: Request) => (req.session as typeof req.session & { user?: { employeeId?: string; isSuperUser?: boolean } })?.user;

@Controller({ version: '1', path: 'custom-groups' })
export class CustomGroupsController {
  constructor(private readonly customGroupsService: CustomGroupsService) {}

  @Post()
  async createCustomGroup(@Body() customGroupDto: CreateCustomGroupsDto) {
    return await this.customGroupsService.createCustomGroup(customGroupDto);
  }

  @Post('members')
  async addCustomGroupMembers(@Body() customGroupMembersDto: CreateCustomGroupMembersDto) {
    return await this.customGroupsService.assignCustomGroupMembers(customGroupMembersDto);
  }

  @Delete('members')
  async unassignCustomGroupMembers(@Body() customGroupMembersDto: CreateCustomGroupMembersDto) {
    return await this.customGroupsService.unassignCustomGroupMembers(customGroupMembersDto);
  }

  @Put()
  async updateCustomGroup(@Body() customGroupDto: UpdateCustomGroupsDto) {
    return await this.customGroupsService.updateCustomGroup(customGroupDto);
  }

  @Get('/schedule-sheets/')
  async getAllScheduleSheet(@Query('schedule_base') scheduleBase: ScheduleBase, @Req() req: Request) {
    return await this.customGroupsService.getAllScheduleSheet(scheduleBase, sessionUser(req));
  }


  /** printable month view (landscape): schedule_ids required; custom_group_ids, natures optional (comma separated); period whole | first (1-15) | second (16-end) */
  @Get('monthly-schedule')
  async getMonthlySchedule(
    @Query('year') year: string,
    @Query('month') month: string,
    @Query('schedule_ids') scheduleIds: string,
    @Query('custom_group_ids') customGroupIds?: string,
    @Query('natures') natures?: string,
    @Query('period') period?: string
  ) {
    const list = (v?: string) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);
    return await this.customGroupsService.getMonthlySchedule(Number(year), Number(month), list(scheduleIds), list(customGroupIds), list(natures), period === 'first' || period === 'second' ? period : 'whole');
  }

  @Get()
  async getAllCustomGroups() {
    return await this.customGroupsService.crud().findAll({ find: { order: { name: 'ASC' } } });
  }

  @Get(':custom_group_id')
  async getCustomGroupDetails(
    @Param('custom_group_id') customGroupId: string,
    @Query('schedule_id') scheduleId: string,
    @Query('date_from') dateFrom: Date,
    @Query('date_to') dateTo: Date
  ) {
    return await this.customGroupsService.getCustomGroupDetails(customGroupId, scheduleId, dateFrom, dateTo);
  }

  @Get(':custom_group_id/unassigned')
  async getCustomGroupUnassignedMembers(@Param('custom_group_id') customGroupId: string) {
    return await this.customGroupsService.getCustomGroupUnassignedMembers(customGroupId);
  }

  @Get(':custom_group_id/unassigned/dropdown/rank-file')
  async getCustomGroupUnassignedMembersRankFileDropDown(@Param('custom_group_id') customGroupId: string) {
    return await this.customGroupsService.getCustomGroupUnassignedMembersDropDown(customGroupId, true);
  }

  @Get(':custom_group_id/unassigned/dropdown/job-order-cos')
  async getCustomGroupUnassignedMembersJobOrderCOSDropDown(@Param('custom_group_id') customGroupId: string) {
    return await this.customGroupsService.getCustomGroupUnassignedMembersDropDown(customGroupId, false);
  }

  @Get(':custom_group_id/assigned')
  async getCustomGroupAssignedMembers(@Param('custom_group_id') customGroupId: string) {
    return await this.customGroupsService.getCustomGroupAssignedMembers(customGroupId);
  }

  @Delete(':custom_group_id')
  async deleteCustomGroup(@Param('custom_group_id') id: string) {
    return await this.customGroupsService.deleteCustomGroup(id);
  }
}
