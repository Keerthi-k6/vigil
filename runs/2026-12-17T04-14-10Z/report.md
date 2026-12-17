# Vigil morning report: 2026-12-17T04-14-10Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/3)
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different server adapter.")`
- Expected/actual: E                             AssertionError: expected DieselServer.run() to start the (fake) app after emitting a deprecation warning, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
__________ TestDieselServerDeprecation.test_run_calls_depr_correctly ___________

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_calls_depr_correctly>

    def test_run_calls_depr_correctly(self):
        started = []
    
        class FakeApp(object):
            def __init__(self, handler, port=None):
                self.port = port
    
            def run(self):
                started.append(self.port)
    
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeApp
        diesel.protocols = protocols
        protocols.wsgi = wsgi
        fakes = {'diesel': diesel, 'diesel.protocols': protocols,
                 'diesel.protocols.wsgi': wsgi}
        saved = dict((k, sys.modules.get(k)) for k in fakes)
        sys.modules.update(fakes)
        try:
            server = bottle.DieselServer(port=12345)
            with warnings.catch_warnings():
                warnings.simplefilter('ignore')
                try:
>                   server.run(lambda environ, start_response: [])

test/test_diesel_server.py:36: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer()
handler = <function TestDieselServerDeprecation.test_run_calls_depr_correctly.<locals>.<lambda> at 0x106b89800>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server.TestDieselServerDeprecation testMethod=test_run_calls_depr_correctly>

    def test_run_calls_depr_correctly(self):
        started = []
    
        class FakeApp(object):
            def __init__(self, handler, port=None):
                self.port = port
    
            def run(self):
                started.append(self.port)
    
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeApp
        diesel.protocols = protocols
        protocols.wsgi = wsgi
        fakes = {'diesel': diesel, 'diesel.protocols': protocols,
                 'diesel.protocols.wsgi': wsgi}
        saved = dict((k, sys.modules.get(k)) for k in fakes)
        sys.modules.update(fakes)
        try:
            server = bottle.DieselServer(port=12345)
            with warnings.catch_warnings():
                warnings.simplefilter('ignore')
                try:
                    server.run(lambda environ, start_response: [])
                except Exception as exc:
>                   self.fail("expected DieselServer.run() to start the "
                              "(fake) app after emitting a deprecation "
                              "warning, got %s: %s" % (type(exc).__name__, exc))
E                             AssertionError: expected DieselServer.run() to start the (fake) app after emitting a deprecation warning, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:38: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServerDeprecation::test_run_calls_depr_correctly
1 failed in 0.12s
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
- fix: 16.2s over 1 run
- pr: 0.7s over 1 run
- scout: 0.6s over 1 run
- test: 30.6s over 1 run
- verify: 36.7s over 1 run
- worktree: 1.2s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T04:14:11.800Z
  - scout (re-entered)
  - worktree (re-entered)
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
