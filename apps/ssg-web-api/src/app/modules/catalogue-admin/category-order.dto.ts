import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsString, Length, Matches, Max, Min } from 'class-validator';

export class ReplaceCategoryOrderDto {
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,128}$/)
  request_id!: string;

  @IsInt()
  @Min(0)
  @Max(2147483646)
  expected_version!: number;

  @Transform(({ value }) => Array.isArray(value)
    ? value.map((code: unknown) => typeof code === 'string' ? code.trim().toUpperCase() : code)
    : value)
  @IsArray()
  @ArrayMaxSize(10000)
  @IsString({ each: true })
  @Length(1, 40, { each: true })
  @Matches(/^[^\p{C}<>]+$/u, { each: true })
  product_codes!: string[];
}
