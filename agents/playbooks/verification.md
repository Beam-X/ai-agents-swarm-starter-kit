# Check the change

Start with the public behavior. Write a failing assertion for the requested change and keep the previous behavior covered. Include a realistic edge case. For a bug, reproduce the failure first.

Run the named tests with the test tool. Keep existing cases and their names. Assert observable results independently of the implementation. Call the new API and check its result. An import or a `typeof` check alone can pass against a throwing stub.

Create instances of new classes inside each named test because a constructor failure in `beforeEach` or at the top of the file counts as a setup error. A named test that passes on the candidate may fail on the base through an assertion or an exception, including a missing method or field. Setup errors, empty files, timeouts and skips do not count. A deliberate mutation must fail by assertion. A reviewer should look for a plausible defect that would still pass.

Avoid external services and real customer data. Document any missing prerequisite in the response.
