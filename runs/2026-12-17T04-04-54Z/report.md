# Vigil morning report: 2026-12-17T04-04-54Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/3)
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different WSGI server adapter.")`
- Expected/actual: E                   AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the server, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
_____________ TestDieselServer.test_run_emits_deprecation_warning ______________

self = <test.test_diesel_server.TestDieselServer testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """ DieselServer.run() must warn about deprecation, not crash in depr() """
        started = []
    
        class FakeApp:
            def __init__(self, handler, port=None):
                started.append((handler, port))
    
            def run(self):
                pass
    
        fake = {
            'diesel': types.ModuleType('diesel'),
            'diesel.protocols': types.ModuleType('diesel.protocols'),
            'diesel.protocols.wsgi': types.ModuleType('diesel.protocols.wsgi'),
        }
        fake['diesel.protocols.wsgi'].WSGIApplication = FakeApp
    
        handler = object()
        server = bottle.DieselServer(port=8081)
        with mock.patch.dict(sys.modules, fake):
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
>                   server.run(handler)

test/test_diesel_server.py:35: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer(), handler = <object object at 0x109e1dba0>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server.TestDieselServer testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        """ DieselServer.run() must warn about deprecation, not crash in depr() """
        started = []
    
        class FakeApp:
            def __init__(self, handler, port=None):
                started.append((handler, port))
    
            def run(self):
                pass
    
        fake = {
            'diesel': types.ModuleType('diesel'),
            'diesel.protocols': types.ModuleType('diesel.protocols'),
            'diesel.protocols.wsgi': types.ModuleType('diesel.protocols.wsgi'),
        }
        fake['diesel.protocols.wsgi'].WSGIApplication = FakeApp
    
        handler = object()
        server = bottle.DieselServer(port=8081)
        with mock.patch.dict(sys.modules, fake):
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
                    server.run(handler)
                except Exception as exc:
>                   self.fail("expected DieselServer.run() to emit a "
                              "DeprecationWarning and start the server, got "
                              "%s: %s" % (type(exc).__name__, exc))
E                   AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the server, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:37: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServer::test_run_emits_deprecation_warning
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
- fix: 11.9s over 1 run
- pr: 6.0s over 1 run
- scout: 0.0s over 1 run
- test: 28.0s over 1 run
- verify: 43.2s over 1 run
- worktree: 3.4s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T04:04:56.638Z
  - scout (re-entered)
  - worktree (re-entered)
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
