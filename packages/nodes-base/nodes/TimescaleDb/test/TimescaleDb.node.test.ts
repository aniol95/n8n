import type { ICredentialDataDecryptedObject } from 'n8n-workflow';

import { getTimescaleDbConfig } from '../TimescaleDb.node';

describe('TimescaleDb connection config', () => {
	const credentials: ICredentialDataDecryptedObject = {
		host: 'tsdb.example.com',
		port: 5432,
		database: 'metrics',
		user: 'reader',
		password: 'pw',
	};

	it('passes the connection fields through', () => {
		expect(getTimescaleDbConfig({ ...credentials, ssl: 'require' })).toMatchObject(credentials);
	});

	it.each<[string, ICredentialDataDecryptedObject, boolean, string]>([
		['allow', { ssl: 'allow' }, true, 'allow'],
		['require', { ssl: 'require' }, true, 'require'],
		['disable', { ssl: 'disable' }, false, 'disable'],
		['no stored value', {}, false, 'disable'],
	])('reads SSL %s with Ignore SSL Issues off', (_name, ssl, expectedSsl, expectedSslMode) => {
		const config = getTimescaleDbConfig({ ...credentials, allowUnauthorizedCerts: false, ...ssl });

		expect(config).toMatchObject({ ssl: expectedSsl, sslmode: expectedSslMode });
	});

	// The SSL selector is hidden behind the toggle, so a credential saved with the
	// toggle on carries no SSL value. Reading it would resolve to sslmode 'disable'
	// and drop encryption, which is what this guards.
	it.each<[string, ICredentialDataDecryptedObject]>([
		['no stored value', {}],
		['disable', { ssl: 'disable' }],
		['allow', { ssl: 'allow' }],
		['require', { ssl: 'require' }],
	])(
		'keeps TLS and skips verification with Ignore SSL Issues on, whatever SSL holds (%s)',
		(_name, ssl) => {
			const config = getTimescaleDbConfig({ ...credentials, allowUnauthorizedCerts: true, ...ssl });

			expect(config.ssl).toEqual({ rejectUnauthorized: false });
			expect(config).not.toHaveProperty('sslmode');
		},
	);
});
