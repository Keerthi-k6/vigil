# Vigil morning report: 2026-12-17T04-06-35Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/3)
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different server adapter, such as 'wsgiref' o…`
- Expected/actual: E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the server, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
_ TestDieselServerDeprecation.test_run_emits_deprecation_warning_without_error _

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning_without_error>

    def test_run_emits_deprecation_warning_without_error(self):
        server = bottle.DieselServer(port=8080)
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
>               server.run(lambda environ, start_response: [])

test/test_diesel_server.py:48: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer()
handler = <function TestDieselServerDeprecation.test_run_emits_deprecation_warning_without_error.<locals>.<lambda> at 0x109519a80>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning_without_error>

    def test_run_emits_deprecation_warning_without_error(self):
        server = bottle.DieselServer(port=8080)
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                server.run(lambda environ, start_response: [])
        except Exception as exc:
>           self.fail("expected DieselServer.run() to emit a DeprecationWarning "
                      "and start the server, got %s: %s"
                      % (type(exc).__name__, exc))
E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the server, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:50: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning_without_error
1 failed in 0.10s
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
- fix: 12.9s over 1 run
- pr: 0.7s over 1 run
- scout: 1.0s over 1 run
- test: 29.4s over 1 run
- verify: 37.7s over 1 run
- worktree: 0.0s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T04:06:38.917Z
  - worktree (re-entered)
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
