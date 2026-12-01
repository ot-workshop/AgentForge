// Test script node: exits non-zero and writes nothing.
process.stderr.write('this script always fails\n');
process.exit(3);
