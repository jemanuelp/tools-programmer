# Bounded V2 client transport

This is a development candidate, not a loadable plugin or installable bundle.
The V1 integration and `sync opencode-v2` fail-closed behavior are unchanged.

The exact `@opencode/client` and `@opencode/plugin` 2.2.5 candidate dependencies
and development dependencies are pinned in `package.json` and `package-lock.json`.
Publication alone does not establish compatibility. No OpenCode CLI dependency
is installed and no service is discovered, started or contacted by the tests.

```sh
cd integrations/opencode-v2
npm ci --ignore-scripts --no-audit --no-fund
npm run check
node --test bounded-fetch.test.mjs read-client.test.mjs
```

`client-contract.ts` checks the released package types without replacement
declarations or `skipLibCheck`. It does not certify the JavaScript implementations
or establish complete plugin compilation.

`withReadClient` requires an explicitly authorized endpoint, authentication headers
and injected fetch. Each invocation has one shared 9-request/3-second budget,
1 MiB per successful response and 2 MiB aggregate. The deadline starts when the
operation is created and includes the entire read callback, not only its HTTP
requests. A caller abort or timeout rejects the operation even if the callback
is still pending. Only `GET` and `HEAD` reach the injected fetch; the check uses
the effective request method, including any override. Redirects are rejected and
non-success bodies are cancelled without parsing their content. Request aborts
and disposal still interrupt transport reads.

The plugin's native context does not expose an authenticated HTTP transport.
This helper must not be wired using ambient credentials or service discovery.
The selected native in-process adapter will be a separate implementation with
explicitly documented equivalent limits. Installed-host proof belongs to #50.
