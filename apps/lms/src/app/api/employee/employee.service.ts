import { EmployeeTrainingView } from '@gscwd-api/models';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class EmployeeService {
  constructor(private readonly dataSource: DataSource) {}

  async findTraininDetailsByEmployeeId(employeeId: string) {
    try {
      const repo = this.dataSource.getRepository(EmployeeTrainingView);

      const result = await repo.find({
        where: {
          employeeId: employeeId,
        },
      });

      return result;
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Not Found', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * Trainings of one employee (HRMS Learning & Development > LND): completed LMS trainings the employee attended
   * (accepted nominee, own batch dates when batched) and completed other trainings (conference, seminar, ...) they joined.
   * One row per training, learning service providers joined; latest first.
   */
  async findTrainingsOfEmployee(employeeId: string) {
    try {
      const rows = (await this.dataSource.query(
        `
        SELECT * FROM (
          SELECT td.training_details_id id,
                 'LMS Training' source,
                 COALESCE(NULLIF(td.course_title, ''), tde.course_title) title,
                 DATE_FORMAT(COALESCE(tn.training_start, td.training_start), '%Y-%m-%d') dateFrom,
                 DATE_FORMAT(COALESCE(tn.training_end, td.training_end), '%Y-%m-%d') dateTo,
                 td.number_of_hours numberOfHours,
                 td.training_type trainingType,
                 NULL category,
                 td.location location,
                 ts.name trainingSource,
                 (SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(ld.organization_name, ''), CONCAT_WS(' ', ld.first_name, ld.middle_name, ld.last_name)) SEPARATOR ', ')
                    FROM training_lsp_details tsd INNER JOIN lsp_details ld ON ld.lsp_details_id = tsd.lsp_details_id_fk
                   WHERE tsd.training_details_id_fk = td.training_details_id) lspName,
                 tn.nominee_type nomineeType
            FROM training_nominees tn
           INNER JOIN training_distributions tdi ON tdi.training_distribution_id = tn.training_distribution_id_fk
           INNER JOIN training_details td ON td.training_details_id = tdi.training_details_id_fk
            LEFT JOIN training_designs tde ON tde.training_design_id = td.training_design_id_fk
            LEFT JOIN training_sources ts ON ts.training_source_id = td.training_source_id_fk
           WHERE tn.employee_id_fk = ? AND tn.status = 'accepted' AND td.status = 'completed'
          UNION ALL
          SELECT ot.other_training_id,
                 'Other Training',
                 ot.title,
                 DATE_FORMAT(ot.date_from, '%Y-%m-%d'),
                 DATE_FORMAT(ot.date_to, '%Y-%m-%d'),
                 NULL,
                 ot.training_type,
                 ot.category,
                 ot.location,
                 NULL,
                 NULL,
                 NULL
            FROM other_training_participants otp
           INNER JOIN other_trainings ot ON ot.other_training_id = otp.other_training_id_fk
           WHERE otp.employee_id_fk = ? AND ot.status = 'completed'
        ) trainings
        GROUP BY id, source, title, dateFrom, dateTo, numberOfHours, trainingType, category, location, trainingSource, lspName, nomineeType
        ORDER BY dateFrom DESC, title;`,
        [employeeId, employeeId],
      )) as Record<string, unknown>[];
      return rows.map((r) => ({ ...r, numberOfHours: r.numberOfHours === null ? null : Number(r.numberOfHours) }));
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Not Found', HttpStatus.NOT_FOUND);
    }
  }
}
