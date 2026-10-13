import { SCIM_SCHEMAS } from './types';

export { SCIM_SCHEMAS };

export class ScimError extends Error {
  status: number;
  scimType?: string;

  constructor(status: number, detail: string, scimType?: string) {
    super(detail);
    this.status = status;
    this.scimType = scimType;
  }

  toBody(): Record<string, unknown> {
    const body: Record<string, unknown> = {
      schemas: [SCIM_SCHEMAS.ERROR],
      status: String(this.status),
      detail: this.message,
    };
    if (this.scimType) {
      body.scimType = this.scimType;
    }
    return body;
  }

  static notFound(detail = 'Resource not found'): ScimError {
    return new ScimError(404, detail);
  }

  static uniqueness(detail: string): ScimError {
    return new ScimError(409, detail, 'uniqueness');
  }

  static invalidFilter(detail: string): ScimError {
    return new ScimError(400, detail, 'invalidFilter');
  }

  static invalidSyntax(detail: string): ScimError {
    return new ScimError(400, detail, 'invalidSyntax');
  }

  static invalidValue(detail: string): ScimError {
    return new ScimError(400, detail, 'invalidValue');
  }

  static forbidden(detail: string): ScimError {
    return new ScimError(403, detail);
  }
}
