# Vigil morning report: 2026-12-23T07-49-08Z

Tonight in one line: 16 findings examined, 1 verified, 15 withheld or failed, $5.50 spent.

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

- AaKAg043eYfQzW3Yq49D (javascript:S3403, `src/matrix.js`): withheld, no_failing_test at test
- AaKAg043eYfQzW3Yq49E (javascript:S3403, `src/matrix.js`): withheld, no_failing_test at test
- AaKAg043eYfQzW3Yq49F (javascript:S3403, `src/matrix.js`): withheld, no_failing_test at test
- AaKAg043eYfQzW3Yq49G (javascript:S3403, `src/matrix.js`): withheld, no_failing_test at test
- AaKAg043eYfQzW3Yq49H (javascript:S3403, `src/matrix.js`): withheld, sonar_check_failed at verify
- AaKAg043eYfQzW3Yq49O (javascript:S3403, `src/matrix.js`): withheld, no_failing_test at test
- AaKAg043eYfQzW3Yq49P (javascript:S3403, `src/matrix.js`): withheld, no_failing_test at test
- AaKAoQlReYfQzW3YsBZ1 (python:S5443, `src/libtmux/_internal/env.py`): withheld, no_failing_test at test
- AaKAoQm8eYfQzW3YsBZ2 (python:S1763, `src/libtmux/session.py`): withheld, no_failing_test at test
- AaKh0OVYvH-HVFCbYsVk (python:S3827, `httplib2/__init__.py`): withheld, no_failing_test at verify
- AaKh0oH_kguuLLD4Ke2X (python:S5779, `src/dateutil/parser/_parser.py`): withheld, no_failing_test at verify
- AaKh0oH_kguuLLD4Ke2Y (python:S5779, `src/dateutil/parser/_parser.py`): withheld, no_failing_test at verify
- AaKh0oH_kguuLLD4Ke2Z (python:S5779, `src/dateutil/parser/_parser.py`): withheld, no_failing_test at verify
- AaKh0oH_kguuLLD4Ke2a (python:S5779, `src/dateutil/parser/_parser.py`): withheld, no_failing_test at verify
- AaKh0oH_kguuLLD4Ke2b (python:S5779, `src/dateutil/parser/_parser.py`): withheld, no_failing_test at verify

## What went wrong

Nothing went wrong that the log recorded.

## Spend and timings

- Spent: $5.50 of $24.00
- Pull requests opened: 0 of 3
- fix: 111.7s over 5 runs
- scout: 6.7s over 6 runs
- test: 250.9s over 5 runs
- verify: 2.2s over 5 runs
- worktree: 5.3s over 5 runs

## Steps retried after a restart

None.
