# Vigil morning report: 2026-12-17T04-45-26Z

## Bugs you would have shipped

### javascript:S3403 in `src/matrix.js:271`

- Issue: AaKAg043eYfQzW3Yq49C. Remove this "!==" check; it will always be true. Did you mean to use "!="?
- State: pr_opened (https://github.com/Keerthi-k6/matrix/pull/1)
- One-line diff: `- if (this.get(i, i) !== 0) return false;  + if (Number(this.get(i, i)) !== 0) return false;`
- Expected/actual: AssertionError: expected false to be true // Object.is equality

Failing output on the base:

```
RUN  v3.2.7 /Users/konkimk/oss/vigil/.work/matrix/_verify/AaKAg043eYfQzW3Yq49C/base

 ❯ src/__tests__/matrix/isDistance_loose_zero.test.js (1 test | 1 failed) 4ms
   × isDistance zero diagonal check > should treat a loosely-equal zero diagonal as zero 4ms
     → expected false to be true // Object.is equality


 Test Files  1 failed (1)
      Tests  1 failed (1)
   Start at  10:16:32
   Duration  444ms (transform 81ms, setup 0ms, collect 126ms, tests 4ms, environment 0ms, prepare 67ms)


 DEPRECATED  'basic' reporter is deprecated and will be removed in Vitest v3.
Remove 'basic' from 'reporters' option. To match 'basic' reporter 100%, use configuration:
{
  "test": {
    "reporters": [
      [
        "default",
        {
          "summary": false
        }
      ]
    ]
  }
}

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/__tests__/matrix/isDistance_loose_zero.test.js > isDistance zero diagonal check > should treat a loosely-equal zero diagonal as zero
AssertionError: expected false to be true // Object.is equality

[32m- Expected[39m
[31m+ Received[39m

[32m- true[39m
[31m+ false[39m

 ❯ src/__tests__/matrix/isDistance_loose_zero.test.js:23:20
     21|       );
     22|     }
     23|     expect(result).toBe(true);
       |                    ^
     24|   });
     25| });

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯
```

Passing output on the patch:

```
RUN  v3.2.7 /Users/konkimk/oss/vigil/.work/matrix/_verify/AaKAg043eYfQzW3Yq49C/patch

 ✓ src/__tests__/matrix/isDistance_loose_zero.test.js (1 test) 1ms


 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  10:16:34
   Duration  484ms (transform 81ms, setup 0ms, collect 125ms, tests 1ms, environment 0ms, prepare 81ms)


 DEPRECATED  'basic' reporter is deprecated and will be removed in Vitest v3.
Remove 'basic' from 'reporters' option. To match 'basic' reporter 100%, use configuration:
{
  "test": {
    "reporters": [
      [
        "default",
        {
          "summary": false
        }
      ]
    ]
  }
}
```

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

- Spent: $1.00 of $5.00
- Pull requests opened: 1 of 1
- fix: 25.6s over 1 run
- pr: 5.7s over 1 run
- scout: 1.1s over 1 run
- test: 34.7s over 1 run
- verify: 38.3s over 1 run
- worktree: 3.1s over 1 run

## Steps retried after a restart

None.
