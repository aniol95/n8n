import type { Logger } from '@n8n/backend-common';
import type { LeasesConfig } from '@n8n/config';
import type { LeaseKindRepository, LeaseSessionRepository } from '@n8n/db';
import { UnexpectedError } from '@n8n/errors';
import type { Lease, LeaseKindOptions, LeaseProvider, LeaseSource, LeaseStatus } from '@n8n/leases';

import type { LeaseTransaction } from '@/services/durable-lease.service';

import { KindSession, type SessionClock } from './kind-session';
import { assertLeaseTimings } from './lease-timings';

export interface DatabaseLeaseProviderDeps {
	config: LeasesConfig;
	kinds: LeaseKindRepository;
	sessions: LeaseSessionRepository;
	hostId: string;
	bootId: string;
	clock: SessionClock;
	logger: Logger;
}

type Holder = (lease: Lease<LeaseTransaction>) => Promise<void>;

export class DatabaseLeaseProvider implements LeaseProvider<LeaseTransaction> {
	private readonly sources = new Map<string, LeaseSource>();

	private readonly holders = new Map<string, Holder>();

	private readonly runtimes = new Map<string, KindSession>();

	constructor(private readonly deps: DatabaseLeaseProviderDeps) {}

	async registerHolder(kind: string, options: LeaseKindOptions, hold: Holder): Promise<void> {
		const { config } = this.deps;
		const leaseSeconds = options.leaseSeconds ?? config.leaseSeconds;
		assertLeaseTimings(
			{ leaseSeconds, renewSeconds: config.renewSeconds, marginSeconds: config.marginSeconds },
			`Lease kind "${kind}"`,
		);
		this.holders.set(kind, hold);

		const existing = this.runtimes.get(kind);
		if (existing) {
			// An earlier call for this kind rejected; reusing its runtime avoids a second beat.
			existing.setLeaseSeconds(leaseSeconds);
			await existing.ensureSession();
			return;
		}

		const runtime = new KindSession({
			kind,
			leaseSeconds,
			renewSeconds: config.renewSeconds,
			marginSeconds: config.marginSeconds,
			hostId: this.deps.hostId,
			bootId: this.deps.bootId,
			kinds: this.deps.kinds,
			sessions: this.deps.sessions,
			clock: this.deps.clock,
			logger: this.deps.logger,
		});
		this.runtimes.set(kind, runtime);
		await runtime.start();
	}

	registerSource(kind: string, source: LeaseSource): void {
		this.sources.set(kind, source);
	}

	async sync(kind: string, _scope?: readonly string[]): Promise<void> {
		throw new UnexpectedError(`Lease sync is not available for kind "${kind}"`);
	}

	async status(kind: string, _keys: readonly string[]): Promise<LeaseStatus[]> {
		throw new UnexpectedError(`Lease status is not available for kind "${kind}"`);
	}

	async stop(): Promise<void> {
		await Promise.allSettled(
			[...this.runtimes.values()].map(async (runtime) => await runtime.stop()),
		);
	}
}
