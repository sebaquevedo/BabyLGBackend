import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Superset body for `POST /websites/:id/integrations/:kind/connect` (design freeze L1: "me gusta
 * la propuesta del superset"). Validation error codes are message-level so the error contract
 * stays `400 { code }`, following the websites DTO style.
 */
export class ConnectIntegrationDto {
  /** The site URL the human pasted, permissive on purpose (`https://WWW.Kinesilk.cl/`). */
  @IsString()
  @IsNotEmpty({ message: 'url_invalid' })
  @MaxLength(2000, { message: 'url_invalid' })
  url!: string;

  @IsIn(['app-password', 'connector'], { message: 'mode_invalid' })
  mode!: 'app-password' | 'connector';

  /** Required when `mode` is `app-password`. */
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'app_password_invalid' })
  @MaxLength(200, { message: 'app_password_invalid' })
  username?: string;

  /** Required when `mode` is `app-password`. */
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'app_password_invalid' })
  @MaxLength(500, { message: 'app_password_invalid' })
  appPassword?: string;

  /** Required when `mode` is `connector` (citera-connector plugin, later slice). */
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'connector_body_invalid' })
  @MaxLength(500, { message: 'connector_body_invalid' })
  apiKey?: string;
}
