import { CrudHelper, CrudService } from '@gscwd-api/crud';
import { CreateOvertimeImmediateSupervisorDto, OvertimeImmediateSupervisor } from '@gscwd-api/models';
import { HttpException, HttpStatus, Injectable, InternalServerErrorException } from '@nestjs/common';

@Injectable()
export class OvertimeImmediateSupervisorService extends CrudHelper<OvertimeImmediateSupervisor> {
  constructor(private readonly crudService: CrudService<OvertimeImmediateSupervisor>) {
    super(crudService);
  }

  async assignOvertimeImmediateSupervisor(createOvertimeImmediateSupervisorDto: CreateOvertimeImmediateSupervisorDto) {
    // temporarily reassigned personnel cannot be overtime immediate supervisors
    const reassigned = await this.crudService.getRepository().query(
      `SELECT 1 FROM ${process.env.HRMS_DB_NAME}employee_temporary_assignment t
        WHERE t.employee_id_fk = ? AND t.status = 'active' AND t.deleted_at IS NULL
          AND t.date_from <= CURDATE() AND (t.date_to IS NULL OR t.date_to >= CURDATE()) LIMIT 1`,
      [createOvertimeImmediateSupervisorDto.employeeId]
    );
    if (reassigned.length > 0)
      throw new HttpException('Temporarily reassigned personnel cannot be overtime immediate supervisors.', HttpStatus.BAD_REQUEST);
    return await this.crudService.create({ dto: createOvertimeImmediateSupervisorDto, onError: () => new InternalServerErrorException() });
  }
}
