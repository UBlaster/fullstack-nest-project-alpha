import { shutdownTelemetry } from './instrumentation';
import 'reflect-metadata';
import { Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { createAppValidationPipe } from './validation.pipe';
import { appLogger, configureObservability } from './observability/http';

@Module({ imports: [AppModule] })
class ApiModule implements OnApplicationShutdown {
	onApplicationShutdown() {
		return shutdownTelemetry();
	}
}

async function bootstrap() {
	const app = await NestFactory.create(ApiModule, { rawBody: true, logger: appLogger });
	app.enableShutdownHooks();
	configureObservability(app);

	app.enableCors({
		origin: process.env.CORS_ORIGIN || 'http://localhost:5173',
		exposedHeaders: ['X-Request-ID'],
	});
	app.useGlobalPipes(createAppValidationPipe());

	const swaggerDocument = SwaggerModule.createDocument(
		app,
		new DocumentBuilder().setTitle('Workspace Docs API').addBearerAuth().build(),
	);
	SwaggerModule.setup('api/docs', app, swaggerDocument);

	await app.listen(process.env.PORT || 3000, '0.0.0.0');
	new Logger('Release').log(
		JSON.stringify({
			event: 'release_started',
			release: 'D',
			instance: process.env.TASK7_INSTANCE_ID ?? String(process.pid),
			role: 'api',
		}),
	);
}
void bootstrap().catch(() => {
	appLogger.error('API bootstrap failed', 'Lifecycle');
	process.exitCode = 1;
});
