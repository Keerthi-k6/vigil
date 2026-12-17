# Vigil morning report: 2026-12-17T05-25-48Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: verified
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different server adapter.")`
- Expected/actual: E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning (and then fail only on the missing diesel import), got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
________ TestDieselServerDeprecation.test_run_emits_deprecation_warning ________

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        server = bottle.DieselServer(host='127.0.0.1', port=0)
        caught = []
        error = None
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            try:
                server.run(lambda environ, start_response: [])
            except ImportError:
                pass  # diesel is not installed; expected after the deprecation call
            except Exception as exc:
                error = exc
        if error is not None:
>           self.fail("expected DieselServer.run() to emit a DeprecationWarning "
                      "(and then fail only on the missing diesel import), got %s: %s"
                      % (type(error).__name__, error))
E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning (and then fail only on the missing diesel import), got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:22: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning
1 failed in 0.39s
```

Passing output on the patch:

```
.                                                                        [100%]
1 passed in 0.24s
```

## Withheld items

None.

## Spend and timings

- Spent: $1.00 of $20.00
- Pull requests opened: 0 of 3
- fix: 28.0s over 1 run
- pr: 0.0s over 1 run
- scout: 1.5s over 1 run
- test: 34.3s over 1 run
- verify: 42.8s over 1 run
- worktree: 1.1s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T05:25:52.411Z
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
