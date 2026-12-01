module.exports = {
  default: {
    // Every feature under features/. The application automation baseline may legitimately be empty (features/ holds only
    // .gitkeep until the AI QA workflow generates automation), so this must not name any individual feature file.
    // A run that executes zero scenarios is NOT a pass: support/run-tests-with-report.js fails it.
    paths: ['features/**/*.feature'],
    require: ['step_definitions/**/*.js', 'support/hooks.js'],
    format: ['pretty', 'json:reports/cucumber-report.json'],
    publishQuiet: true
  }
};
