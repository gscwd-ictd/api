import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { CreateOvertimeApplicationDto, OvertimeApplication } from '@gscwd-api/models';
import { OvertimeStatus } from '@gscwd-api/utils';
import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { EmployeesService } from '../../../../employees/core/employees.service';

@Injectable()
export class OvertimeApplicationService extends CrudHelper<OvertimeApplication> {
  constructor(
    private readonly crudService: CrudService<OvertimeApplication>,
    private readonly employeeService: EmployeesService,
    private readonly dataSource: DataSource
  ) {
    super(crudService);
  }
  async createOvertimeApplication(createOvertimeApplicationDto: CreateOvertimeApplicationDto, entityManager: EntityManager) {
    return await this.crudService.transact<OvertimeApplication>(entityManager).create({
      dto: createOvertimeApplicationDto,
      onError: (error) => {
        console.log(error);
        throw new InternalServerErrorException();
      },
    });
  }

  /**
   * filerIds: overtimes filed by these supervisors are also included (direct reports of the manager); otherwise an
   * overtime must include one of employeeIds (the manager's organization).
   */
  async getOvertimeApplicationByEmployeeIdsAndOvertimeId(employeeIds: string[], overtimeApplicationId: string, filerIds: string[] = []) {
    const overtime = (
      await this.rawQuery(
        `
        SELECT DISTINCT overtime_application_id overtimeApplicationId, COALESCE(ois.employee_id_fk, oa.manager_id_fk) employeeId, planned_date plannedDate, estimated_hours estimatedHours, purpose, oa.status status,oapp.approved_by approvedBy,oapp.date_approved dateApproved,oapp.remarks remarks,oa.created_at dateOfFiling 
          FROM overtime_application oa 
        INNER JOIN overtime_employee oe ON oa.overtime_application_id = oe.overtime_application_id_fk 
        INNER JOIN overtime_approval oapp ON oapp.overtime_application_id_fk = oa.overtime_application_id
        LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
        WHERE (oe.employee_id_fk IN (?) OR COALESCE(ois.employee_id_fk, oa.manager_id_fk) IN (?)) AND overtime_application_id = ?;
    `,
        [employeeIds.length ? employeeIds : [''], filerIds.length ? filerIds : [''], overtimeApplicationId]
      )
    )[0] as {
      overtimeApplicationId: string;
      employeeId: string;
      plannedDate: string;
      dateApproved: Date;
      estimatedHours: string;
      purpose: string;
      status: string;
      approvedBy: string;
    };

    const _approvedBy =
      overtime.approvedBy === null || overtime.approvedBy === ''
        ? null
        : (await this.employeeService.getEmployeeDetails(overtime.approvedBy)).employeeFullName;

    return { ...overtime, approvedBy: _approvedBy };
  }

  async getOvertimeApplicationsByEmployeeIds(employeeIds: string[], managerId: string, filerIds: string[] = []) {
    //!TODO INVESTIGATE LATER
    //RIGHT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk
    //AND oa.manager_id_fk<>?
    const employees = (await this.rawQuery(
      `
        SELECT DISTINCT 
        overtime_application_id overtimeApplicationId, 
        COALESCE(ois.employee_id_fk, oa.manager_id_fk) employeeId, 
        DATE_FORMAT(planned_date,'%Y-%m-%d') plannedDate, 
        estimated_hours estimatedHours, 
        purpose, 
        oa.status status,
        oapp.date_approved dateApproved,
        oapp.remarks remarks,
        oa.created_at dateOfFiling 
          FROM overtime_application oa 
        INNER JOIN overtime_employee oe ON oa.overtime_application_id = oe.overtime_application_id_fk 
        INNER JOIN overtime_approval oapp ON oapp.overtime_application_id_fk = oa.overtime_application_id
        LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
        WHERE (oe.employee_id_fk IN (?) OR COALESCE(ois.employee_id_fk, oa.manager_id_fk) IN (?)) AND (ois.employee_id_fk <> ? OR oa.manager_id_fk <> ?) 
        AND (oapp.manager_id_fk = ? 
        OR oapp.manager_id_fk IS NULL) AND planned_date >= date_add(NOW(), INTERVAL -120 DAY) 
        ORDER BY DATE_FORMAT(planned_date,'%Y-%m-%d') DESC ;
    `,
      [employeeIds.length ? employeeIds : [''], filerIds.length ? filerIds : [''], managerId, managerId, managerId]
    )) as {
      overtimeApplicationId: string;
      employeeId: string;
      dateApproved: Date;
      plannedDate: string;
      estimatedHours: string;
      purpose: string;
      status: string;
      dateOfFiling: Date;
    }[];
    return employees;
  }

  async getOvertimeApplicationsByEmployeeIdsByStatus(employeeIds: string[], status: OvertimeStatus) {
    //!TODO INVESTIGATE LATER
    const employees = (await this.rawQuery(
      `
        SELECT DISTINCT overtime_application_id overtimeApplicationId, COALESCE(ois.employee_id_fk, oa.manager_id_fk) employeeId, planned_date plannedDate, estimated_hours estimatedHours, purpose, oa.status status,oapp.remarks remarks 
          FROM overtime_application oa 
        INNER JOIN overtime_employee oe ON oa.overtime_application_id = oe.overtime_application_id_fk 
        INNER JOIN overtime_approval oapp ON oapp.overtime_application_id_fk = oa.overtime_application_id
        LEFT JOIN overtime_immediate_supervisor ois ON ois.overtime_immediate_supervisor_id = oa.overtime_immediate_supervisor_id_fk 
        WHERE oe.employee_id_fk IN (?) AND oa.status = ? ORDER BY planned_date ASC;
    `,
      [employeeIds, status]
    )) as {
      overtimeApplicationId: string;
      employeeId: string;
      plannedDate: string;
      estimatedHours: string;
      purpose: string;
      status: string;
    }[];
    return employees;
  }
}
