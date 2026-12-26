import { DatabaseEntity, IEntity } from '@gscwd-api/crud';
import { Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Index } from 'typeorm';
import { Schedule } from '../schedule';
import { CustomGroups } from '../custom-groups';

@Index('IDX_es_employee_dates', ['employeeId', 'dateFrom', 'dateTo'])
@Entity({ name: 'employee_schedule' })
export class EmployeeSchedule extends DatabaseEntity implements IEntity {
  @PrimaryGeneratedColumn('uuid', { name: 'employee_schedule_id' })
  id: string;

  @JoinColumn({ name: 'schedule_id_fk' })
  @ManyToOne(() => Schedule, (schedule) => schedule.id)
  scheduleId: Schedule;

  @JoinColumn({ name: 'custom_group_id_fk' })
  @ManyToOne(() => CustomGroups, (customGroup) => customGroup.id)
  customGroupId: CustomGroups;

  @Column({ name: 'employee_id_fk' })
  employeeId: string;

  @Column({ name: 'date_from', nullable: true })
  dateFrom: Date;

  @Column({ name: 'date_to', nullable: true })
  dateTo: Date;

  /** EMS user who added the schedule (scheduling sheet owner); null for older rows */
  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy?: string;
}
