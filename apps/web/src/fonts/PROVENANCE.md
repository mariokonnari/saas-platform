# Provenance of the vendored Inter files

Decision note N98 in `docs/project-brief.md`. These files are copied, not installed: there is no
`@fontsource-variable/inter` dependency, and `apps/web/src/styles/fonts.css` is our own.

| Item         | Value                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------- |
| Package      | `@fontsource-variable/inter` 5.3.0                                                                             |
| Published    | 2026-07-19 (npm registry)                                                                                      |
| Tarball      | `https://registry.npmjs.org/@fontsource-variable/inter/-/inter-5.3.0.tgz`                                      |
| Integrity    | `sha512-OupL48va4JNofb97w6NYeF9S7W/kHNKM0Er8Dem5nqi4jeOLrVJDoE8tZEpnMJmtkvNbB1EIPPwHcdkF6b1oUA==` (matches the registry) |
| Fetched with | `npm pack @fontsource-variable/inter@5.3.0 --ignore-scripts`, once, on 2026-10-29; extracted into an empty folder |
| Licence      | SIL Open Font License 1.1, copied unchanged from the package's `LICENSE` to `OFL.txt`                          |
| Upstream     | Inter, by The Inter Project Authors, https://github.com/rsms/inter                                             |

Each file is the package's `files/<name>` byte for byte (no subsetting, no conversion).

| File                              | Bytes  | sha256                                                             |
| --------------------------------- | ------ | ------------------------------------------------------------------ |
| `inter-latin-wght-normal.woff2`     | 48256  | `3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62` |
| `inter-latin-ext-wght-normal.woff2` | 85068  | `34b9c504cab7a73e37b746343a449132e56cf7b5481af2cb81dc74dcff25c956` |
| `inter-greek-wght-normal.woff2`     | 18996  | `1be3448e292fbf05ffe176fe1e43f135013d50b1e7d324ad1a558f623d3bb6f6` |
| `OFL.txt`                         | (text) | `3b0a5fca3d17942cde889069889dedbbbd075e9b599968c82a95f4d944e9b345` |

The same hashes are the font allowlist in `apps/web/test/design/fonts.allowlist.json`. To update Inter: fetch the
new tarball the same way, replace the files, and change this note and the allowlist in the same commit; the test
fails until all three agree.
