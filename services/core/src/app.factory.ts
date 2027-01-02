import 'reflect-metadata';
import { type INestApplication, type LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { DIPLOMA_BATCH_ROUTE, LARGE_BODY_BYTES, largeJsonBody } from './common/large-json-body';
import { ProblemDetailsFilter } from './common/problem-details.filter';
import { countAnswers } from './metrics/http.metrics';
import { RouteTemplateGuard } from './tracing/route-template';

/** Structured JSON logs (ADR-011). Never logs request bodies, headers or personal data. */
export class JsonLogger implements LoggerService {
  private write(level: string, message: unknown, context?: string): void {
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level, service: 'civora-core', context, msg: String(message) }) + '\n');
  }
  log(message: unknown, context?: string): void { this.write('info', message, context); }
  error(message: unknown, _trace?: string, context?: string): void { this.write('error', message, context); }
  warn(message: unknown, context?: string): void { this.write('warn', message, context); }
  debug(message: unknown, context?: string): void { this.write('debug', message, context); }
  verbose(message: unknown, context?: string): void { this.write('trace', message, context); }
}

export async function createApp(opts: { logger?: LoggerService | false } = {}): Promise<INestApplication> {
  // rawBody: the bytes of each JSON body are kept next to the parsed body, so that a payment provider's webhook signature
  // is checked over exactly what was sent (Phase 8, P8-SEC2; modules/payments/payment-webhooks.controller.ts).
  const app = await NestFactory.create(AppModule, { logger: opts.logger ?? new JsonLogger(), bufferLogs: false, rawBody: true });
  const http = app.getHttpAdapter().getInstance() as { disable?: (name: string) => void };
  http.disable?.('x-powered-by');
  app.use(countAnswers); // before anything that can answer (finding S11-14)
  // Phase 9 week 6: a diploma batch's body may reach 1 MiB (the gateway's limit); every other route keeps 100 kB.
  app.use(largeJsonBody(DIPLOMA_BATCH_ROUTE, LARGE_BODY_BYTES));
  app.useGlobalFilters(new ProblemDetailsFilter());
  app.useGlobalGuards(new RouteTemplateGuard()); // never refuses: the route template for tracing (src/tracing/route-template.ts)
  app.enableShutdownHooks();
  return app;
}

/** Public OpenAPI contract (ADR-015). /metrics is excluded; internal routes never appear in the public contract. */
export function buildOpenApi(app: INestApplication, version: string): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('CIVORA Core API')
    .setDescription('Platform endpoints, and from Phase 3 identity and mandates. Synthetic data only; no production integrations.')
    .setVersion(version)
    .setLicense('Proprietary — all rights reserved', 'https://docs.civora.invalid/licence')
    .addServer('http://localhost:3000', 'Local development cell')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Access token from the cell\'s Keycloak realm (5 minutes)' })
    .build();
  return SwaggerModule.createDocument(app, config);
}
