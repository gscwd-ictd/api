import { Controller, Get, Param } from '@nestjs/common';
import { EmployeeService } from './employee.service';
import { MessagePattern, Payload, RpcException } from '@nestjs/microservices';

@Controller({ version: '1', path: 'employee' })
export class EmployeeController {
  constructor(private readonly employeeService: EmployeeService) {}

  /** completed trainings of one employee (LMS trainings and other trainings), for HRMS Learning & Development */
  @Get(':employeeId/trainings')
  async findTrainingsOfEmployee(@Param('employeeId') employeeId: string) {
    return await this.employeeService.findTrainingsOfEmployee(employeeId);
  }

  @MessagePattern('find_trainings_of_employee')
  async findTrainingsOfEmployeeMicro(@Payload() employeeId: string) {
    try {
      return await this.employeeService.findTrainingsOfEmployee(employeeId);
    } catch (error) {
      throw new RpcException(error);
    }
  }

  @Get(':employeeId')
  async findAllTrainingByEmployeeId(@Param('employeeId') employeeId: string) {
    try {
      return await this.employeeService.findTraininDetailsByEmployeeId(employeeId);
    } catch (error) {
      throw new RpcException(error);
    }
  }

  @MessagePattern('find_all_employee_training_by_employee_id')
  async findAllTrainingByEmployeeIdMicro(@Payload() employeeId: string) {
    try {
      return await this.employeeService.findTraininDetailsByEmployeeId(employeeId);
    } catch (error) {
      throw new RpcException(error);
    }
  }
}
