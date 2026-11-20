import { UserError } from '@n8n/errors';

export interface LeaseTimings {
	leaseSeconds: number;
	renewSeconds: number;
	marginSeconds: number;
}

export function assertLeaseTimings(timings: LeaseTimings, subject: string): void {
	const { leaseSeconds, renewSeconds, marginSeconds } = timings;

	if (![leaseSeconds, renewSeconds, marginSeconds].every(Number.isInteger)) {
		throw new UserError(`${subject}: lease, renewal and margin must be whole numbers of seconds`);
	}
	if (leaseSeconds < 8) {
		throw new UserError(`${subject}: lease must be at least 8 seconds, got ${leaseSeconds}`);
	}
	if (marginSeconds < 1) {
		throw new UserError(`${subject}: margin must be at least 1 second, got ${marginSeconds}`);
	}
	if (renewSeconds < 1) {
		throw new UserError(`${subject}: renewal must be at least 1 second, got ${renewSeconds}`);
	}
	const maxRenewSeconds = (leaseSeconds - marginSeconds) / 3;
	if (renewSeconds > maxRenewSeconds) {
		throw new UserError(
			`${subject}: renewal must be at most a third of lease minus margin (${maxRenewSeconds} seconds), got ${renewSeconds}`,
		);
	}
}
