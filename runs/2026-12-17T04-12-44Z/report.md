# Vigil morning report: 2026-12-17T04-12-44Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/3)
- One-line diff: `- depr(0, 13, "fapws3 is not maintained and support will be dropped.") - depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "fapws3 is not maintained and support wil…`
- Expected/actual: E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
________ TestDieselServerDeprecation.test_run_emits_deprecation_warning ________

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """DieselServer.run() must emit a DeprecationWarning, not fail with
        a TypeError because depr() is called without its 'fix' argument."""
        server = bottle.DieselServer()
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                try:
>                   server.run(lambda environ, start_response: [])

test/test_diesel_server.py:16: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer()
handler = <function TestDieselServerDeprecation.test_run_emits_deprecation_warning.<locals>.<lambda> at 0x108bbd760>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """DieselServer.run() must emit a DeprecationWarning, not fail with
        a TypeError because depr() is called without its 'fix' argument."""
        server = bottle.DieselServer()
        try:
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                try:
                    server.run(lambda environ, start_response: [])
                except ImportError:
                    pass  # diesel is not installed; expected after the warning
        except TypeError as exc:
>           self.fail("expected DieselServer.run() to emit a DeprecationWarning, "
                      "got %s: %s" % (type(exc).__name__, exc))
E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:20: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning
1 failed in 0.11s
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
- Pull requests opened: 1 of 3
- fix: 15.7s over 1 run
- pr: 0.7s over 1 run
- scout: 1.0s over 1 run
- test: 23.8s over 1 run
- verify: 36.4s over 1 run
- worktree: 1.0s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T04:13:27.423Z
  - verify (re-entered)
  - pr (re-entered)
