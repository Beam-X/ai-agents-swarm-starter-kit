# Check the change

Start with the public behavior. Write a failing assertion for the requested change and keep the previous behavior covered. Include a realistic edge case. For a bug, reproduce the failure first.

Run the named tests with the test tool. A missing import, skipped test or crash is a setup failure. A useful negative control fails because an observable result is wrong. Keep test expectations independent of the implementation. A reviewer should look for a plausible defect that would still pass.

Avoid external services and real customer data. Document any missing prerequisite in the response.
