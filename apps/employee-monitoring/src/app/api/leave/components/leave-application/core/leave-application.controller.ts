import { CreateLeaveApplicationDto, UpdateLeaveApplicationDto } from '@gscwd-api/models';
import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { LeaveApplicationGuard } from '../misc/leave-application.guard';
import { LeaveApplicationService } from './leave-application.service';
import { Throttle } from '@nestjs/throttler';

@Controller({ version: '1', path: '/leave-application' })
export class LeaveApplicationController {
  constructor(private readonly leaveApplicationService: LeaveApplicationService) {}

  @UseGuards(LeaveApplicationGuard)
  @Throttle({ default: { limit: 1, ttl: 10000 } })
  @Post()
  async addLeaveApplication(@Body() createLeaveApplicationDto: CreateLeaveApplicationDto) {
    return await this.leaveApplicationService.createLeaveApplication(createLeaveApplicationDto);
  }

  /** employee edits own leave application until the HRMO certifies it (leave type cannot be changed) */
  @Throttle({ default: { limit: 1, ttl: 5000 } })
  @Put(':leave_application_id')
  async updateLeaveApplication(@Param('leave_application_id') id: string, @Body() updateLeaveApplicationDto: UpdateLeaveApplicationDto) {
    return await this.leaveApplicationService.updateLeaveApplication(id, updateLeaveApplicationDto);
  }

  @Get('details/:employee_id/:leave_application_id')
  async getLeaveApplicationDetails(@Param('employee_id') employeeId: string, @Param('leave_application_id') leaveApplicationId: string) {
    return await this.leaveApplicationService.getLeaveApplicationDetails(leaveApplicationId, employeeId);
  }

  @Get(':employee_id')
  async getLeaveApplicationByEmployeeId(@Param('employee_id') employeeId: string) {
    return await this.leaveApplicationService.getLeaveApplicationByEmployeeId(employeeId);
  }

  /** separation status for the Employee Portal: separated permanent / casual employees may file Terminal Leave only */
  @Get('separation/:employee_id')
  async getSeparationStatus(@Param('employee_id') employeeId: string) {
    return await this.leaveApplicationService.getSeparationStatus(employeeId);
  }

  /** HR: when the employee returned to work (first DTR log after the leave) compared with the date of filing */
  @Get('filing-check/:leave_application_id')
  async getFilingCheck(@Param('leave_application_id') leaveApplicationId: string) {
    return await this.leaveApplicationService.getFilingCheck(leaveApplicationId);
  }

  @Get('unavailable-dates/:employee_id')
  async getUnavailableDates(@Param('employee_id') employeeId: string, @Query('exclude') excludeLeaveApplicationId?: string) {
    return await this.leaveApplicationService.getUnavailableDates(employeeId, excludeLeaveApplicationId);
  }

  @Get('supervisor/:supervisor_id')
  async getLeavesUnderSupervisor(@Param('supervisor_id') supervisorId: string) {
    return await this.leaveApplicationService.getLeavesUnderSupervisor(supervisorId);
  }
}
