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
      // LMS database is PostgreSQL
      const rows = (await this.dataSource.query(
        `
        SELECT DISTINCT * FROM (
          SELECT td.training_details_id::text AS "id",
                 'LMS Training' AS "source",
                 COALESCE(NULLIF(td.course_title, ''), tde.course_title)::text AS "title",
                 to_char(COALESCE(tn.training_start, td.training_start), 'YYYY-MM-DD') AS "dateFrom",
                 to_char(COALESCE(tn.training_end, td.training_end), 'YYYY-MM-DD') AS "dateTo",
                 td.number_of_hours::numeric AS "numberOfHours",
                 td.training_type::text AS "trainingType",
                 NULL::text AS "category",
                 td.location::text AS "location",
                 ts.name::text AS "trainingSource",
                 (SELECT string_agg(DISTINCT COALESCE(NULLIF(ld.organization_name, ''), concat_ws(' ', ld.first_name, ld.middle_name, ld.last_name)), ', ')
                    FROM training_lsp_details tsd
                   INNER JOIN lsp_details ld ON ld.lsp_details_id = tsd.lsp_details_id_fk AND ld.deleted_at IS NULL
                   WHERE tsd.training_details_id_fk = td.training_details_id AND tsd.deleted_at IS NULL) AS "lspName",
                 tn.nominee_type::text AS "nomineeType"
            FROM training_nominees tn
           INNER JOIN training_distributions tdi ON tdi.training_distribution_id = tn.training_distribution_id_fk AND tdi.deleted_at IS NULL
           INNER JOIN training_details td ON td.training_details_id = tdi.training_details_id_fk AND td.deleted_at IS NULL
            LEFT JOIN training_designs tde ON tde.training_design_id = td.training_design_id_fk
            LEFT JOIN training_sources ts ON ts.training_source_id = td.training_source_id_fk
           WHERE tn.employee_id_fk = $1 AND tn.deleted_at IS NULL
             AND tn.status::text = 'accepted' AND td.status::text = 'completed'
          UNION ALL
          SELECT ot.other_training_id::text,
                 'Other Training',
                 ot.title::text,
                 to_char(ot.date_from, 'YYYY-MM-DD'),
                 to_char(ot.date_to, 'YYYY-MM-DD'),
                 NULL::numeric,
                 ot.training_type::text,
                 ot.category::text,
                 ot.location::text,
                 NULL::text,
                 NULL::text,
                 NULL::text
            FROM other_training_participants otp
           INNER JOIN other_trainings ot ON ot.other_training_id = otp.other_training_id_fk AND ot.deleted_at IS NULL
           WHERE otp.employee_id_fk = $1 AND otp.deleted_at IS NULL AND ot.status::text = 'completed'
        ) trainings
        ORDER BY "dateFrom" DESC NULLS LAST, "title";`,
        [employeeId],
      )) as Record<string, unknown>[];
      return rows.map((r) => ({ ...r, numberOfHours: r.numberOfHours === null ? null : Number(r.numberOfHours) }));
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Not Found', HttpStatus.NOT_FOUND);
    }
  }
}
