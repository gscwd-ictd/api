import { CrudHelper, CrudService } from '@gscwd-api/crud';
import {
  CreateAdditionalNomineeDto,
  CreateNomineeDto,
  CreateStandInNomineeDto,
  RequirementsDto,
  TrainingBatchDto,
  TrainingNominee,
  UpdateTrainingNomineeStatusDto,
} from '@gscwd-api/models';
import { NomineeType, TrainingNomineeRaw, TrainingNomineeStatus, TrainingStatus } from '@gscwd-api/utils';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { HrmsEmployeesService } from '../../../../../services/hrms';
import { EntityManager, In, IsNull, MoreThanOrEqual, Not } from 'typeorm';
import { TrainingRequirementsService } from '../../requirements';
import { Cron } from '@nestjs/schedule';

@Injectable()
export class TrainingNomineesService extends CrudHelper<TrainingNominee> {
  constructor(
    private readonly crudService: CrudService<TrainingNominee>,
    private readonly hrmsEmployeesService: HrmsEmployeesService,
    private readonly trainingRequirementsService: TrainingRequirementsService
  ) {
    super(crudService);
  }

  /* find all standin nominee by distribution id */
  async findStandInNomineeByDistributionId(distributionId: string) {
    try {
      const slot = await this.crudService
        .getRepository()
        .createQueryBuilder('tn')
        .select('td.no_of_slots', 'slots')
        .addSelect(
          `(td.no_of_slots - count(case when tn.status in ('accepted', 'pending') and tn.nominee_type = 'nominee' then 1 end))`,
          'availableSlots'
        )
        .innerJoin('training_distributions', 'td', 'tn.training_distribution_id_fk = td.training_distribution_id')
        .where('td.training_distribution_id = :distributionId', { distributionId: distributionId })
        .groupBy('td.no_of_slots')
        .getRawOne();

      const nominees = (await this.crudService.findAll({
        find: {
          relations: {
            trainingDistribution: true,
          },
          select: {
            id: true,
            employeeId: true,
          },
          where: {
            nomineeType: NomineeType.STAND_IN,
            trainingDistribution: {
              id: distributionId,
            },
          },
        },
      })) as Array<TrainingNominee>;

      const standin = await Promise.all(
        nominees.map(async (items) => {
          /* find employee name by employee id */
          const employeeName = (await this.hrmsEmployeesService.findEmployeesById(items.employeeId)).fullName;

          return {
            nomineeId: items.id,
            employeeId: items.employeeId,
            name: employeeName,
          };
        })
      );

      return {
        slots: slot.slots,
        availableSlots: parseInt(slot.availableSlots),
        standin: standin,
      };
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
  }

  /* create standin nominee */
  async createStandinNominee(data: CreateStandInNomineeDto) {
    try {
      const { nomineeId, standinId } = data;

      const nominee = await this.crudService.update({
        updateBy: {
          id: nomineeId,
        },
        dto: {
          isReplacedBy: standinId,
        },
        onError: () => {
          throw new HttpException('Error on updating nominee.', HttpStatus.BAD_REQUEST);
        },
      });

      if (nominee.affected > 0) {
        return await this.crudService.update({
          updateBy: {
            id: standinId,
          },
          dto: {
            nomineeType: NomineeType.NOMINEE,
            status: TrainingNomineeStatus.ACCEPTED,
            isProxyBy: nomineeId,
          },
        });
      } else {
        throw new HttpException('Not found', HttpStatus.NOT_FOUND);
      }
    } catch (error) {
      Logger.error(error);
      if (error instanceof HttpException) throw error;
      throw new HttpException('Bad request', HttpStatus.BAD_REQUEST);
    }
  }

  /* microservices for employees portal */

  /* create nominee */
  async createNominee(data: CreateNomineeDto, entityManager: EntityManager) {
    try {
      const { trainingDistribution, employeeId, nomineeType } = data;
      return await this.crudService.transact<TrainingNominee>(entityManager).create({
        dto: {
          trainingDistribution: {
            id: trainingDistribution,
          },
          employeeId: employeeId,
          nomineeType: nomineeType,
        },
        onError: (error) => {
          throw error;
        },
      });
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Bad request', HttpStatus.BAD_REQUEST);
    }
  }

  /* find all training nominee by distribution id (nominee type = nominee or stand-in) */
  async findAllNomineesByDistributionId(data: TrainingNomineeRaw) {
    try {
      const { trainingId, supervisorId, nomineeType } = data;
      /* find all training training nominee */
      const distribution = (await this.crudService.findAll({
        find: {
          relations: {
            trainingDistribution: true,
          },
          select: {
            id: true,
            trainingDistribution: {
              id: true,
              supervisorId: true,
            },
            employeeId: true,
            status: true,
            nomineeType: true,
            remarks: true,
          },
          where: {
            nomineeType: nomineeType,
            trainingDistribution: {
              supervisorId: supervisorId,
              trainingDetails: {
                id: trainingId,
                status: MoreThanOrEqual(TrainingStatus.PENDING),
              },
            },
          },
        },
        onError: (error) => {
          throw error;
        },
      })) as Array<TrainingNominee>;

      const result = await Promise.all(
        distribution.map(async (items) => {
          /* find employee name by employee id */
          const employeeName = (await this.hrmsEmployeesService.findEmployeesById(items.employeeId)).fullName;

          /* custom return */
          return {
            employeeId: items.employeeId,
            name: employeeName,
            nomineeType: items.nomineeType,
            status: items.status,
            remarks: items.remarks,
          };
        })
      );

      result.sort((a, b) => (a.name > b.name ? 1 : -1));

      return result;
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /* find all training nominee by training id */
  async findAllNomineeByTrainingId(
    trainingId: string,
    trainingStatus: TrainingStatus,
    nomineeType: NomineeType,
    nomineeStatus: TrainingNomineeStatus
  ) {
    try {
      /* find all training training nominee */
      const distribution = (await this.crudService.findAll({
        find: {
          relations: {
            trainingDistribution: true,
          },
          select: {
            id: true,
            trainingDistribution: {
              id: true,
              supervisorId: true,
            },
            employeeId: true,
            status: true,
            nomineeType: true,
            isReplacedBy: true,
            isProxyBy: true,
            remarks: true,
          },
          where: {
            nomineeType: nomineeType,
            status: nomineeStatus,
            trainingDistribution: {
              trainingDetails: {
                id: trainingId,
                status: MoreThanOrEqual(trainingStatus),
              },
            },
            employeeId: Not('05b06b28-b191-11ed-a79b-000c29f95a80'),
          },
        },
        onError: (error) => {
          throw error;
        },
      })) as Array<TrainingNominee>;

      const nominees = await Promise.all(
        distribution.map(async (items) => {
          /* find employee name by employee id */
          const employeeName = await this.hrmsEmployeesService.findEmployeeDetailsByEmployeeId(items.employeeId);

          /* find supervisor name by employee id */
          const supervisorName = await this.hrmsEmployeesService.findEmployeesById(items.trainingDistribution.supervisorId);

          const remarks = items.isProxyBy !== null ? 'Replaced ' + (await this.findNomineeDetailsByNomineeId(items.isProxyBy)).name : items.remarks;

          return {
            nomineeId: items.id,
            employeeId: items.employeeId,
            companyId: employeeName.companyId,
            name: employeeName.employeeFullName,
            status: items.status,
            remarks: remarks,
            isReplacedBy: items.isReplacedBy !== null ? true : false,
            assignment: employeeName.assignment.name,
            supervisor: {
              distributionId: items.trainingDistribution.id,
              supervisorId: items.trainingDistribution.supervisorId,
              name: supervisorName.fullName,
            },
          };
        })
      );

      return nominees.sort((a, b) => (a.name > b.name ? 1 : -1));
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /* find all training details by employee id */
  async findAllTrainingByEmployeeId(employeeId: string) {
    try {
      /* find all training details */
      const trainingDetails = (await this.crudService.findAll({
        find: {
          relations: {
            trainingDistribution: {
              trainingDetails: {
                trainingDesign: true,
              },
            },
          },
          select: {
            id: true,
            trainingDistribution: {
              id: true,
              supervisorId: true,
              trainingDetails: {
                id: true,
                trainingDesign: {
                  courseTitle: true,
                },
                courseTitle: true,
                location: true,
                trainingStart: true,
                trainingEnd: true,
                source: {
                  name: true,
                },
                type: true,
                status: true,
              },
            },
            batchNumber: true,
            trainingStart: true,
            trainingEnd: true,
            status: true,
            remarks: true,
          },
          where: [
            {
              employeeId: employeeId,
              nomineeType: NomineeType.NOMINEE,
              trainingDistribution: {
                trainingDetails: {
                  status: MoreThanOrEqual(TrainingStatus.ON_GOING_NOMINATION),
                },
              },
            },
          ],
          order: {
            status: 'DESC',
          },
        },
        onError: (error) => {
          throw error;
        },
      })) as Array<TrainingNominee>;

      return await Promise.all(
        trainingDetails.map(async (items) => {
          /* find supervisor name by supervisor id */
          const supervisorName = (await this.hrmsEmployeesService.findEmployeesById(items.trainingDistribution.supervisorId)).fullName;

          /* custom returns */
          return {
            supervisorName: supervisorName,
            nomineeId: items.id,
            name: items.trainingDistribution.trainingDetails.courseTitle || items.trainingDistribution.trainingDetails.trainingDesign.courseTitle,
            location: items.trainingDistribution.trainingDetails.location,
            trainingStart: items.trainingDistribution.trainingDetails.trainingStart,
            trainingEnd: items.trainingDistribution.trainingDetails.trainingEnd,
            trainingStatus: items.trainingDistribution.trainingDetails.status,
            nomineeStatus: items.status,
            remarks: items.remarks,
            batchNumber: items.batchNumber,
            batchStart: items.trainingStart,
            batchEnd: items.trainingEnd,
          };
        })
      );
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /*
   * Employee Portal "Trainings": the trainings the employee accepted (nominee or stand-in) once approved by the GM
   * (for batching onward), with the employee's own batch and requirements only (no participants, no recommendation).
   */
  async findAcceptedTrainingsByEmployeeId(employeeId: string) {
    try {
      const nominees = (await this.crudService.findAll({
        find: {
          relations: { trainingDistribution: { trainingDetails: { trainingDesign: true, source: true } } },
          select: {
            id: true,
            batchNumber: true,
            trainingStart: true,
            trainingEnd: true,
            nomineeType: true,
            trainingDistribution: {
              id: true,
              trainingDetails: {
                id: true,
                courseTitle: true,
                courseContent: true,
                location: true,
                trainingStart: true,
                trainingEnd: true,
                numberOfHours: true,
                deadlineForSubmission: true,
                trainingRequirements: true,
                type: true,
                status: true,
                source: { id: true, name: true },
                trainingDesign: { id: true, courseTitle: true },
              },
            },
          },
          where: {
            employeeId,
            status: TrainingNomineeStatus.ACCEPTED,
            trainingDistribution: {
              trainingDetails: {
                status: In([
                  TrainingStatus.FOR_BATCHING,
                  TrainingStatus.DONE_BATCHING,
                  TrainingStatus.UPCOMING,
                  TrainingStatus.ON_GOING_TRAINING,
                  TrainingStatus.REQUIREMENTS_SUBMISSION,
                  TrainingStatus.COMPLETED,
                ]),
              },
            },
          },
        },
        onError: (error) => {
          throw error;
        },
      })) as Array<TrainingNominee>;

      const trainings = await Promise.all(
        nominees.map(async (nominee) => {
          const details = nominee.trainingDistribution.trainingDetails;
          const parse = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);
          const required = ((parse(details.trainingRequirements) as Array<{ document: string }>) ?? []).map((r) => r.document);

          /* the employee's own requirements (saved when batched): true = submitted, false = not yet */
          let requirements: Array<{ document: string; submitted: boolean }> = [];
          try {
            const own = await this.trainingRequirementsService.findNomineeRequirementsByNomineeId(nominee.id);
            requirements = own.filter((r) => r.isSelected !== null && required.includes(r.document)).map((r) => ({ document: r.document, submitted: r.isSelected === true }));
          } catch {
            requirements = required.map((document) => ({ document, submitted: false }));
          }

          return {
            nomineeId: nominee.id,
            nomineeType: nominee.nomineeType,
            trainingId: details.id,
            courseTitle: details.courseTitle || details.trainingDesign?.courseTitle,
            courseContent: parse(details.courseContent) ?? [],
            source: details.source?.name,
            type: details.type,
            location: details.location,
            numberOfHours: details.numberOfHours,
            trainingStart: details.trainingStart,
            trainingEnd: details.trainingEnd,
            deadlineForSubmission: details.deadlineForSubmission,
            trainingStatus: details.status,
            trainingDesignId: details.trainingDesign?.id ?? null,
            batchNumber: nominee.batchNumber,
            batchStart: nominee.trainingStart,
            batchEnd: nominee.trainingEnd,
            requirements,
          };
        })
      );

      return trainings.sort((a, b) => new Date(b.trainingStart).getTime() - new Date(a.trainingStart).getTime());
    } catch (error) {
      // log the message only: TypeORM errors hold entity metadata that cannot be turned into JSON
      Logger.error(`findAcceptedTrainingsByEmployeeId(${employeeId}): ${error?.message}`, error?.stack, 'TrainingNomineesService');
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /* edit nominee status by nominee id */
  async updateTrainingNomineeStatus(data: UpdateTrainingNomineeStatusDto) {
    try {
      /* deconstruct data */
      const { nomineeId, ...rest } = data;

      /* edit nominee status */
      return await this.crudService.update({
        updateBy: {
          id: nomineeId,
        },
        dto: {
          ...rest,
        },
        onError: (error) => {
          throw error;
        },
      });
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Bad request', HttpStatus.BAD_REQUEST);
    }
  }

  /* find all nominees in all batches by training id */
  async findAllNomineeInBatchesByTrainingId(trainingId: string) {
    /* find all nominees */
    const nominees = (await this.crudService.findAll({
      find: {
        relations: {
          trainingDistribution: true,
        },
        select: {
          id: true,
          trainingDistribution: {
            id: true,
            supervisorId: true,
          },
          employeeId: true,
          status: true,
          nomineeType: true,
          remarks: true,
        },
        where: {
          nomineeType: NomineeType.NOMINEE,
          status: TrainingNomineeStatus.ACCEPTED,
          batchNumber: IsNull(),
          trainingDistribution: {
            trainingDetails: {
              id: trainingId,
              status: TrainingStatus.FOR_BATCHING,
            },
          },
        },
      },
      onError: (error) => {
        throw error;
      },
    })) as Array<TrainingNominee>;

    return await Promise.all(
      nominees.map(async (items) => {
        /* find supervisor name by employee id */
        const supervisorName = (await this.hrmsEmployeesService.findEmployeesById(items.trainingDistribution.supervisorId)).fullName;

        /* find nominee name by employee id */
        const employeeName = (await this.hrmsEmployeesService.findEmployeesById(items.employeeId)).fullName;

        return {
          nomineeId: items.id,
          employeeId: items.employeeId,
          name: employeeName,
          status: items.status,
          remarks: items.remarks,
          supervisor: {
            supervisorId: items.trainingDistribution.supervisorId,
            name: supervisorName,
          },
        };
      })
    );
  }

  /* insert a batch training */
  async createTrainingBatch(data: Array<TrainingBatchDto>, requirements: RequirementsDto, entityManager: EntityManager) {
    try {
      return await Promise.all(
        data.map(async (items) => {
          /* deconstruct items */
          const { employees, batchNumber, trainingDate } = items;

          /* insert a batch of nominees */
          return await Promise.all(
            employees.map(async (items) => {
              /* deconstruct items */
              const { nomineeId } = items;

              /* insert nominee requirements */
              await this.trainingRequirementsService.createNomineeRequirements(nomineeId, requirements, entityManager);

              /* set a batch of nominees */
              return await this.crudService.transact<TrainingNominee>(entityManager).update({
                updateBy: {
                  id: nomineeId,
                },
                dto: {
                  batchNumber: batchNumber,
                  trainingStart: trainingDate.from,
                  trainingEnd: trainingDate.to,
                },
                onError: (error) => {
                  throw error;
                },
              });
            })
          );
        })
      );
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Bad Request', HttpStatus.BAD_REQUEST);
    }
  }

  /* find all batches by training id */
  async findAllBatchByTrainingId(trainingId: string) {
    try {
      /* find all batch in a training */
      let batch = (await this.crudService.findAll({
        find: {
          select: {
            batchNumber: true,
            trainingStart: true,
            trainingEnd: true,
          },
          order: {
            batchNumber: 'ASC',
          },
          where: {
            batchNumber: Not(IsNull()),
            trainingDistribution: {
              trainingDetails: {
                id: trainingId,
              },
            },
          },
        },
      })) as Array<TrainingNominee>;

      /* distinct batch training */
      batch = await Promise.all(batch.filter((value, index, self) => index === self.findIndex((t) => t.batchNumber === value.batchNumber)));

      return await Promise.all(
        batch.map(async (items) => {
          /* find all employees by batch number */
          const batchEmployees = (await this.crudService.findAll({
            find: {
              relations: {
                trainingDistribution: true,
              },
              select: {
                id: true,
                employeeId: true,
                trainingDistribution: {
                  supervisorId: true,
                },
              },
              where: {
                batchNumber: items.batchNumber,
                trainingDistribution: {
                  trainingDetails: {
                    id: trainingId,
                  },
                },
              },
            },
            onError: (error) => {
              throw error;
            },
          })) as Array<TrainingNominee>;

          const employees = await Promise.all(
            batchEmployees.map(async (items) => {
              /* find employee name by employee id */
              const employeeName = await this.hrmsEmployeesService.findEmployeeDetailsByEmployeeId(items.employeeId);

              /* find supervisor name by employee id */
              const supervisorName = (await this.hrmsEmployeesService.findEmployeesById(items.trainingDistribution.supervisorId)).fullName;

              /* custom return */
              return {
                nomineeId: items.id,
                employeeId: items.employeeId,
                name: employeeName.employeeFullName,
                distributionId: items.trainingDistribution.id,
                assignment: employeeName.assignment.positionTitle,
                supervisor: {
                  supervisorId: items.trainingDistribution.supervisorId,
                  name: supervisorName,
                },
              };
            })
          );

          /* custom return */
          return {
            batchNumber: items.batchNumber,
            trainingDate: {
              from: items.trainingStart,
              to: items.trainingEnd,
            },
            employees: employees,
          };
        })
      );
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /* find all nominees requirements by training id */
  async findAllNomineesRequirementsByTrainingId(trainingId: string) {
    try {
      /* find all batch in a training */
      let batch = (await this.crudService.findAll({
        find: {
          select: {
            batchNumber: true,
            trainingStart: true,
            trainingEnd: true,
          },
          order: {
            batchNumber: 'ASC',
          },
          where: {
            batchNumber: Not(IsNull()),
            trainingDistribution: {
              trainingDetails: {
                id: trainingId,
              },
            },
          },
        },
      })) as Array<TrainingNominee>;

      /* distinct batch training */
      batch = await Promise.all(batch.filter((value, index, self) => index === self.findIndex((t) => t.batchNumber === value.batchNumber)));

      return await Promise.all(
        batch.map(async (items) => {
          /* find all employees by batch number */
          const batchEmployees = (await this.crudService.findAll({
            find: {
              select: {
                id: true,
                employeeId: true,
              },
              where: {
                batchNumber: items.batchNumber,
                trainingDistribution: {
                  trainingDetails: {
                    id: trainingId,
                  },
                },
              },
            },
            onError: (error) => {
              throw error;
            },
          })) as Array<TrainingNominee>;

          const employees = await Promise.all(
            batchEmployees.map(async (items) => {
              /* find employee name by employee id */
              const employeeName = (await this.hrmsEmployeesService.findEmployeesById(items.employeeId)).fullName;

              const requirements = await this.trainingRequirementsService.findNomineeRequirementsByNomineeId(items.id);
              /* custom return */
              return {
                nomineeId: items.id,
                employeeId: items.employeeId,
                name: employeeName,
                requirements: requirements,
              };
            })
          );

          /* custom return */
          return {
            batchNumber: items.batchNumber,
            trainingDate: {
              from: items.trainingStart,
              to: items.trainingEnd,
            },
            employees: employees,
          };
        })
      );
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /* find nominee details by nominee id */
  async findNomineeDetailsByNomineeId(nomineeId: string) {
    try {
      const nominee = await this.crudService.findOneBy({
        findBy: {
          id: nomineeId,
        },
      });

      const name = (await this.hrmsEmployeesService.findEmployeesById(nominee.employeeId)).fullName;

      return {
        nomineeId: nominee.id,
        employeeId: nominee.employeeId,
        name: name,
      };
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
  }

  /* create additional nominee */
  async createAdditionalNominee(data: CreateAdditionalNomineeDto, entityManager: EntityManager) {
    try {
      const { trainingDistributionId, employeeId } = data;

      const nominee = await this.crudService.transact<TrainingNominee>(entityManager).create({
        dto: {
          trainingDistribution: {
            id: trainingDistributionId,
          },
          employeeId: employeeId,
          nomineeType: NomineeType.NOMINEE,
          status: TrainingNomineeStatus.ACCEPTED,
          remarks: 'Additional Trainee',
        },
        onError: () => {
          throw new HttpException('Bad request', HttpStatus.BAD_REQUEST);
        },
      });

      return {
        nomineeId: nominee.id,
        employeeId: nominee.employeeId,
        status: nominee.status,
      };
    } catch (error) {
      Logger.error(error);
      if (error instanceof HttpException) throw error;
      throw new HttpException('Bad request', HttpStatus.BAD_REQUEST);
    }
  }

  async countNomineeByTrainingId(trainingId: string) {
    try {
      return await this.crudService.getRepository().countBy({
        trainingDistribution: {
          trainingDetails: {
            id: trainingId,
          },
        },
        status: TrainingNomineeStatus.ACCEPTED,
      });
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Bad request', HttpStatus.BAD_REQUEST);
    }
  }

  /* update nominee status to no action taken */
  @Cron('* 59 23 * * *')
  async updateNomineeStatusNoActionTaken() {
    try {
      const currentDate = new Date();

      Logger.log('------ update nominee status to no action taken -----------');

      return await this.crudService.update({
        updateBy: {
          trainingDistribution: {
            trainingDetails: {
              trainingStart: currentDate,
            },
          },
        },
        dto: {
          status: TrainingNomineeStatus.NO_ACTION,
        },
        onError: (error) => {
          throw error;
        },
      });
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Bad request, no nominee status update', HttpStatus.BAD_REQUEST);
    }
  }

  async updateNomineeStatusNoActionTakenByTrainingId(trainingId: string, entityManager: EntityManager) {
    try {
      const nominess = await this.findAllNomineeByTrainingId(
        trainingId,
        TrainingStatus.ON_GOING_NOMINATION,
        NomineeType.NOMINEE,
        TrainingNomineeStatus.PENDING
      );

      return await Promise.all(
        nominess.map(async (items) => {
          return await this.crudService.transact<TrainingNominee>(entityManager).update({
            updateBy: {
              id: items.nomineeId,
            },
            dto: {
              status: TrainingNomineeStatus.NO_ACTION,
            },
          });
        })
      );
    } catch (error) {
      Logger.error(error);
      throw new HttpException('Bad request, no nominee status update', HttpStatus.BAD_REQUEST);
    }
  }
}
