import { HolidaysDto, UpdateHolidayDto } from '@gscwd-api/models';
import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { HolidaysService } from './holidays.service';

@Controller({ version: '1', path: 'holidays' })
export class HolidaysController {
  constructor(private readonly holidayService: HolidaysService) {}

  @Post()
  async addHolidays(@Body() holidaysDto: HolidaysDto) {
    return await this.holidayService.addHoliday(holidaysDto);
  }

  /** ?year=YYYY: the holidays of that year; without it: this year and next January (dashboard) */
  @Get()
  async getHolidaysForTheCurrentYear(@Query('year') year?: string) {
    if (year && /^\d{4}$/.test(year)) return await this.holidayService.getHolidaysByYear(Number(year));
    return await this.holidayService.getHolidaysForTheCurrentYear();
  }

  @Get('all')
  async getAllHolidays() {
    return await this.holidayService.getAllHolidays();
  }

  @Post('/:holiday_date')
  async addBackFromHoliday(@Param('holiday_date') holidayDate: Date) {
    return await this.holidayService.addBackFromHoliday(holidayDate);
  }

  @Put()
  async updateHoliday(@Body() updateHolidayDto: UpdateHolidayDto) {
    return await this.holidayService.updateHoliday(updateHolidayDto);
  }

  @Delete(':holiday_id')
  async deleteHoliday(@Param('holiday_id') id: string) {
    return await this.holidayService.deleteHoliday(id);
  }
}
