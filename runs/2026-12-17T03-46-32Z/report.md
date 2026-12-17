# Vigil morning report: 2026-12-17T03-46-32Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3548`

- Issue: AaKArURfvAlXqgBRLgUn. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/1)
- One-line diff: `- depr(0, 13, "fapws3 is not maintained and support will be dropped.")  + depr(0, 13, "fapws3 is not maintained and support will be dropped.", + "Use a different server adapter, such as wsgiref, guni…`
- Expected/actual: E           AssertionError: expected FapwsServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
_ TestFapwsServerDeprecation.test_run_emits_deprecation_warning_without_error __

self = <test.test_fapws_deprecation.TestFapwsServerDeprecation testMethod=test_run_emits_deprecation_warning_without_error>

    def test_run_emits_deprecation_warning_without_error(self):
        """ FapwsServer.run() must call depr() with all required arguments. """
        server = bottle.FapwsServer()
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                try:
>                   server.run(lambda environ, start_response: [])

test/test_fapws_deprecation.py:15: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = FapwsServer()
handler = <function TestFapwsServerDeprecation.test_run_emits_deprecation_warning_without_error.<locals>.<lambda> at 0x10abf9800>

    def run(self, handler):  # pragma: no cover
>       depr(0, 13, "fapws3 is not maintained and support will be dropped.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3548: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_fapws_deprecation.TestFapwsServerDeprecation testMethod=test_run_emits_deprecation_warning_without_error>

    def test_run_emits_deprecation_warning_without_error(self):
        """ FapwsServer.run() must call depr() with all required arguments. """
        server = bottle.FapwsServer()
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                try:
                    server.run(lambda environ, start_response: [])
                except ImportError:
                    pass  # fapws3 is not installed; that is fine here.
        except TypeError as exc:
>           self.fail("expected FapwsServer.run() to emit a DeprecationWarning, "
                      "got %s: %s" % (type(exc).__name__, exc))
E           AssertionError: expected FapwsServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_fapws_deprecation.py:19: AssertionError
=========================== short test summary info ============================
FAILED test/test_fapws_deprecation.py::TestFapwsServerDeprecation::test_run_emits_deprecation_warning_without_error
1 failed in 0.11s
```

Passing output on the patch:

```
.                                                                        [100%]
1 passed in 0.06s
```

### python:S930 in `bottle.py:3617`

- Issue: AaKArURfvAlXqgBRLgUo. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/2)
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different server adapter, such as 'wsgiref' o…`
- Expected/actual: E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
________ TestDieselServerDeprecation.test_run_emits_deprecation_warning ________

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """ DieselServer.run() must emit a DeprecationWarning, not fail in depr() """
        server = bottle.DieselServer()
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                try:
>                   server.run(lambda environ, start_response: [])

test/test_diesel_server.py:16: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer()
handler = <function TestDieselServerDeprecation.test_run_emits_deprecation_warning.<locals>.<lambda> at 0x107241760>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """ DieselServer.run() must emit a DeprecationWarning, not fail in depr() """
        server = bottle.DieselServer()
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                try:
                    server.run(lambda environ, start_response: [])
                except ImportError:
                    pass  # diesel is not installed; the warning is issued first
        except TypeError as exc:
>           self.fail("expected DieselServer.run() to emit a DeprecationWarning, "
                      "got %s: %s" % (type(exc).__name__, exc))
E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:20: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning
1 failed in 0.12s
```

Passing output on the patch:

```
.                                                                        [100%]
1 passed in 0.08s
```

## Withheld items

None.

## Spend and timings

- Spent: $1.00 of $20.00
- Pull requests opened: 1 of 3
- fix: 14.3s over 1 run
- pr: 6.4s over 1 run
- scout: 0.0s over 1 run
- test: 23.8s over 1 run
- verify: 38.3s over 1 run
- worktree: 0.9s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T03:46:34.622Z
  - scout (re-entered)
  - worktree (re-entered)
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
