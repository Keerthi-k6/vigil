# Vigil morning report: 2026-12-17T04-09-42Z

## Bugs you would have shipped

### python:S930 in `bottle.py:3617`

- Issue: AaKAqULUWlL2MjQrJyb0. Add 1 missing arguments; 'depr' expects at least 4 positional arguments.
- State: pr_opened (https://github.com/Keerthi-k6/bottle/pull/3)
- One-line diff: `- depr(0, 13, "Diesel is not tested or supported and will be removed.")  + depr(0, 13, "Diesel is not tested or supported and will be removed.", + "Use a different WSGI server adapter.")`
- Expected/actual: E                             AssertionError: expected DieselServer.run() to start with a deprecation warning, got TypeError: depr() missing 1 required positional argument: 'fix'

Failing output on the base:

```
F                                                                        [100%]
=================================== FAILURES ===================================
________ TestDieselServer.test_run_emits_deprecation_warning_and_starts ________

self = <test.test_diesel_server.TestDieselServer testMethod=test_run_emits_deprecation_warning_and_starts>

    def test_run_emits_deprecation_warning_and_starts(self):
        """ DieselServer.run() should warn about deprecation and then start """
        started = []
    
        class FakeWSGIApplication(object):
            def __init__(self, handler, port=None):
                self.handler = handler
                self.port = port
    
            def run(self):
                started.append(self)
    
        names = ('diesel', 'diesel.protocols', 'diesel.protocols.wsgi')
        saved = dict((n, sys.modules.get(n)) for n in names)
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeWSGIApplication
        diesel.protocols = protocols
        protocols.wsgi = wsgi
        sys.modules.update({'diesel': diesel,
                            'diesel.protocols': protocols,
                            'diesel.protocols.wsgi': wsgi})
        try:
            server = bottle.DieselServer(port=8081)
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
>                   server.run(lambda environ, start_response: [])

test/test_diesel_server.py:40: 
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ 

self = DieselServer()
handler = <function TestDieselServer.test_run_emits_deprecation_warning_and_starts.<locals>.<lambda> at 0x109835800>

    def run(self, handler):
>       depr(0, 13, "Diesel is not tested or supported and will be removed.")
E       TypeError: depr() missing 1 required positional argument: 'fix'

bottle.py:3617: TypeError

During handling of the above exception, another exception occurred:

self = <test.test_diesel_server.TestDieselServer testMethod=test_run_emits_deprecation_warning_and_starts>

    def test_run_emits_deprecation_warning_and_starts(self):
        """ DieselServer.run() should warn about deprecation and then start """
        started = []
    
        class FakeWSGIApplication(object):
            def __init__(self, handler, port=None):
                self.handler = handler
                self.port = port
    
            def run(self):
                started.append(self)
    
        names = ('diesel', 'diesel.protocols', 'diesel.protocols.wsgi')
        saved = dict((n, sys.modules.get(n)) for n in names)
        diesel = types.ModuleType('diesel')
        protocols = types.ModuleType('diesel.protocols')
        wsgi = types.ModuleType('diesel.protocols.wsgi')
        wsgi.WSGIApplication = FakeWSGIApplication
        diesel.protocols = protocols
        protocols.wsgi = wsgi
        sys.modules.update({'diesel': diesel,
                            'diesel.protocols': protocols,
                            'diesel.protocols.wsgi': wsgi})
        try:
            server = bottle.DieselServer(port=8081)
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter('always')
                try:
                    server.run(lambda environ, start_response: [])
                except Exception as exc:
>                   self.fail("expected DieselServer.run() to start with a "
                              "deprecation warning, got %s: %s"
                              % (type(exc).__name__, exc))
E                             AssertionError: expected DieselServer.run() to start with a deprecation warning, got TypeError: depr() missing 1 required positional argument: 'fix'

test/test_diesel_server.py:42: AssertionError
=========================== short test summary info ============================
FAILED test/test_diesel_server.py::TestDieselServer::test_run_emits_deprecation_warning_and_starts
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
- fix: 12.4s over 1 run
- pr: 0.6s over 1 run
- scout: 1.0s over 1 run
- test: 0.0s over 1 run
- verify: 37.3s over 1 run
- worktree: 1.1s over 1 run

## Steps retried after a restart

- Restart 1: resumed at 2026-12-17T04:10:14.943Z
  - test (re-entered)
  - fix (re-entered)
  - verify (re-entered)
  - pr (re-entered)
