# Vigil morning report: 2026-12-17T05-44-57Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: verified
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different server adapter.")`
- Expected/actual: E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
________ TestDieselServerDeprecation.test_run_emits_deprecation_warning ________

self = <test.test_diesel_server_depr.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """ DieselServer.run() must emit a DeprecationWarning, not crash in depr() """
        server = bottle.DieselServer()
        error = None
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            try:
                server.run(lambda environ, start_response: [])
            except ImportError:
                pass  # diesel itself may not be installed; that is fine.
            except Exception as exc:
                error = exc
        if error is not None:
>           self.fail("expected DieselServer.run() to emit a DeprecationWarning, "
                      "got %s: %s" % (type(error).__name__, error))
E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server_depr.py:23: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server_depr.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning
1 failed in 0.08s
```

Passing output on the patch:

```
.                                                                        [100%]
1 passed in 0.07s
```

## Withheld items

None.

## Spend and timings

- Spent: $1.00 of $20.00
- Pull requests opened: 0 of 3
- fix: 11.1s over 1 run
- pr: 0.0s over 1 run
- scout: 0.7s over 1 run
- test: 34.1s over 1 run
- verify: 36.0s over 1 run
- worktree: 1.3s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T05:44:59.694Z
  - scout (re-entered)
  - worktree (re-entered)
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
