# Check the change

Start with the public behavior. Write a failing assertion for the requested change and keep the previous behavior covered. Include a realistic edge case. For a bug, reproduce the failure first.

Run the named tests with the test tool. Keep existing cases and their names. Assert observable results independently of the implementation. The original code may lack a module or export introduced by the task, or throw in the changed implementation during a named test. Other setup errors, empty files, timeouts and skips do not count. A deliberate mutation must fail by assertion. A reviewer should look for a plausible defect that would still pass.

Avoid external services and real customer data. Document any missing prerequisite in the response.
