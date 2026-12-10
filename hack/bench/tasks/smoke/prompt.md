You are a smoke test for the benchmark harness. Do exactly this and nothing else:

1. Create `hello.py` in the current directory with a `main()` that prints `ok`.
2. Run it with `python3 hello.py` and confirm the output is `ok`.
3. Add `test_hello.py` that runs `main()` and asserts it prints `ok`, then run it with `python3 test_hello.py`.
4. Report, in one line each: the files you created, the command you ran, and the exit status.

Repository-relative paths only. Do not touch anything outside this directory.
