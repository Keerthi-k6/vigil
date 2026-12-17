# Vigil morning report: 2026-12-17T04-21-44Z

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
________ TestDieselServerDeprecation.test_run_emits_deprecation_warning ________

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """ DieselServer.run() should emit a DeprecationWarning and then
            continue to start the (stubbed) server. """
        started = []
    
        class FakeApp(object):
            def __init__(self, handler, port=None):
                started.append((handler, port))
    
            def run(self):
                pass
    
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeApp
        fake_modules = {
            'diesel': diesel,
            'diesel.protocols': protocols,
            'diesel.protocols.wsgi': wsgi,
        }
    
        handler = object()
        server = bottle.DieselServer(port=8080)
        error = None
        with mock.patch.dict(sys.modules, fake_modules):
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
                    server.run(handler)
                except Exception as exc:
                    error = exc
    
        if error is not None:
>           self.fail("expected DieselServer.run() to emit a DeprecationWarning "
                      "and start the server, got %s: %s"
                      % (type(error).__name__, error))
E           AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the server, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:46: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning
1 failed in 0.09s
```

Passing output on the patch:

```
.                                                                        [100%]
1 passed in 0.10s
```

## Withheld items

None.

## Spend and timings

- Spent: $1.00 of $6.00
- Pull requests opened: 1 of 1
- fix: 14.7s over 1 run
- pr: 0.7s over 1 run
- scout: 0.6s over 1 run
- test: 41.5s over 1 run
- verify: 34.8s over 1 run
- worktree: 1.0s over 1 run

## Steps retried after a restart

None.
