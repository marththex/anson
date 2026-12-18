// No imports: global setup (which Jest runs without the `.js` specifier mapper), the template
// script and the test helpers all read these.
export const TEMPLATE_DB = 'anson_template';

/** The one `anson_app` password for the whole integration run (a throwaway test value). It holds a
 * backslash and both quote characters on purpose, to cover quoting and URL encoding. */
export const TEST_APP_PASSWORD = 'itest-App-Pw-7q\\x\'"';

/** Databases the harness creates besides the template: every clone and fixture database starts
 * with `t_`. Global setup and teardown drop them all in one sweep. */
export const TEST_DB_LIKE = String.raw`t\_%`;

/** Directory prefixes (under `.anson-dev/`) of fixture dirs that integration files create. */
export const FIXTURE_DIR_PREFIXES = [
  'migrate-fixtures-',
  'm0001-fixtures-',
  'm0002-fixtures-',
  'm0003-fixtures-',
];
