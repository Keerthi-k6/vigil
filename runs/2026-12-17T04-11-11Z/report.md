# Vigil morning report: 2026-12-17T04-11-11Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/3)
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different server adapter.")`
- Expected/actual: E                             AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the app, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
________ TestDieselServerDeprecation.test_run_emits_deprecation_warning ________

self = <test.test_diesel_server_depr.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        started = []
    
        class FakeApp(object):
            def __init__(self, handler, port=None):
                pass
    
            def run(self):
                started.append(True)
    
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeApp
        diesel.protocols = protocols
        protocols.wsgi = wsgi
        fake = {'diesel': diesel, 'diesel.protocols': protocols,
                'diesel.protocols.wsgi': wsgi}
        saved = dict((k, sys.modules.get(k)) for k in fake)
        sys.modules.update(fake)
        try:
            server = bottle.DieselServer(host='127.0.0.1', port=8080)
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
>                   server.run(lambda environ, start_response: [])

test/test_diesel_server_depr.py:37: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer()
handler = <function TestDieselServerDeprecation.test_run_emits_deprecation_warning.<locals>.<lambda> at 0x106da1e40>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server_depr.TestDieselServerDeprecation testMethod=test_run_emits_deprecation_warning>

    def test_run_emits_deprecation_warning(self):
        started = []
    
        class FakeApp(object):
            def __init__(self, handler, port=None):
                pass
    
            def run(self):
                started.append(True)
    
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeApp
        diesel.protocols = protocols
        protocols.wsgi = wsgi
        fake = {'diesel': diesel, 'diesel.protocols': protocols,
                'diesel.protocols.wsgi': wsgi}
        saved = dict((k, sys.modules.get(k)) for k in fake)
        sys.modules.update(fake)
        try:
            server = bottle.DieselServer(host='127.0.0.1', port=8080)
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
                    server.run(lambda environ, start_response: [])
                except Exception as exc:
>                   self.fail("expected DieselServer.run() to emit a "
                              "DeprecationWarning and start the app, got "
                              "%s: %s" % (type(exc).__name__, exc))
E                             AssertionError: expected DieselServer.run() to emit a DeprecationWarning and start the app, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server_depr.py:39: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server_depr.py::TestDieselServerDeprecation::test_run_emits_deprecation_warning
1 failed in 0.10s
```

Passing output on the patch:

```
.                                                                        [100%]
1 passed in 0.10s
```

## Withheld items

None.

## Spend and timings

- Spent: $1.00 of $20.00
- Pull requests opened: 1 of 3
- fix: 0.3s over 1 run
- pr: 0.7s over 1 run
- scout: 1.1s over 1 run
- test: 25.1s over 1 run
- verify: 37.9s over 1 run
- worktree: 1.5s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T04:11:52.173Z
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
