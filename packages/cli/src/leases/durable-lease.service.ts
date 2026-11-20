import { Logger, ModuleRegistry } from '@n8n/backend-common';
import { LeasesConfig } from '@n8n/config';
import type { OperationContext } from '@n8n/db';
import { LeaseKindRepository, LeaseSessionRepository } from '@n8n/db';
import { OnShutdown } from '@n8n/decorators';
import { Service } from '@n8n/di';
import { UnexpectedError } from '@n8n/errors';
import { LeaseService } from '@n8n/leases';
import type { LeaseKind, LeaseStatus } from '@n8n/leases';
import { InstanceSettings } from 'n8n-core';
import { randomUUID } from 'node:crypto';

import { DatabaseLeaseProvider } from './database-lease-provider';
import { systemClock } from './kind-session';
import { assertLeaseTimings } from './lease-timings';

export type LeaseTransaction = OperationContext;

/**
 * The database-backed {@link LeaseService} and its process lifecycle.
 * It is active only when the `leases` module is enabled.
 */
@Service()
export class DurableLeaseService {
	private readonly provider: DatabaseLeaseProvider | undefined;

	private readonly leaseService: LeaseService<LeaseTransaction> | undefined;

	constructor(
		private readonly logger: Logger,
		moduleRegistry: ModuleRegistry,
		instanceSettings: InstanceSettings,
		config: LeasesConfig,
		kinds: LeaseKindRepository,
		sessions: LeaseSessionRepository,
	) {
		const enabled =
			moduleRegistry.eligibleModules.includes('leases') && instanceSettings.instanceType === 'main';
		if (!enabled) return;

		assertLeaseTimings(config, 'N8N_LEASES_*');
		this.provider = new DatabaseLeaseProvider({
			config,
			kinds,
			sessions,
			hostId: instanceSettings.hostId,
			bootId: randomUUID(),
			clock: systemClock,
			logger,
		});
		this.leaseService = new LeaseService(this.provider);
	}

	isActive(): boolean {
		return this.leaseService !== undefined;
	}

	async registerKind(kind: LeaseKind<LeaseTransaction>): Promise<void> {
		if (!this.leaseService) {
			this.logger.debug('Skipped lease kind registration: leases are inactive', {
				kind: kind.name,
			});
			return;
		}
		await this.leaseService.registerKind(kind);
	}

	async changed(kind: string, keys?: readonly string[]): Promise<void> {
		if (!this.leaseService) {
			this.logger.debug('Skipped lease change: leases are inactive', { kind });
			return;
		}
		await this.leaseService.changed(kind, keys);
	}

	async syncAll(): Promise<void> {
		if (!this.leaseService) {
			this.logger.debug('Skipped lease sync: leases are inactive');
			return;
		}
		await this.leaseService.syncAll();
	}

	async status(kind: string, keys: readonly string[]): Promise<LeaseStatus[]> {
		if (!this.leaseService) {
			throw new UnexpectedError('Lease status requested while leases are inactive');
		}
		return await this.leaseService.status(kind, keys);
	}

	@OnShutdown()
	async stop(): Promise<void> {
		await this.provider?.stop();
	}
}
