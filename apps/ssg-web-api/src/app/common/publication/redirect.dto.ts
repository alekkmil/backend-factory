import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDefined, IsOptional, IsString, Length, MaxLength,
  ValidateNested,
} from 'class-validator';

export class RedirectRowDto {
  @IsString()
  @Length(1, 2000)
  old_url!: string;

  @IsString()
  @Length(1, 2000)
  new_url!: string;

  /** Only "301" rows are imported; other values are reported as skipped. */
  @IsDefined()
  http_status!: string | number;
}

export class RedirectBatchDto {
  /** One mapping = a single-element array. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20000)
  @ValidateNested({ each: true })
  @Type(() => RedirectRowDto)
  rows?: RedirectRowDto[];

  /** Alternative to rows: the migration table as CSV text with header old_url,new_url,http_status. */
  @IsOptional()
  @IsString()
  @MaxLength(8_000_000)
  csv?: string;
}

export class RedirectImportDto extends RedirectBatchDto {
  /** Default false: any invalid/conflicting row rejects the whole batch (nothing saved). */
  @IsOptional()
  @IsBoolean()
  skip_invalid?: boolean;
}

export class RedirectLookupQueryDto {
  /** Requested path with query, e.g. /bg/grivni/grivna-s-choveche/?sl=en (absolute ssg.bg URLs accepted). */
  @IsString()
  @Length(1, 2000)
  url!: string;
}

export class RedirectSessionCreateDto {
  @IsOptional()
  @IsString()
  @Length(1, 200)
  label?: string;
}

/** One chunk of a large table: up to 5000 rows (or the same as CSV text with its header). */
export class RedirectChunkDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => RedirectRowDto)
  rows?: RedirectRowDto[];

  @IsOptional()
  @IsString()
  @MaxLength(2_000_000)
  csv?: string;
}

export class RedirectSessionImportDto {
  /** Default false: any invalid/conflicting row rejects the whole import (nothing saved). */
  @IsOptional()
  @IsBoolean()
  skip_invalid?: boolean;
}
