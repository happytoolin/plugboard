import Testing
@testable import Plugboard

@Test func missingTracesDoNotSuggestRetrying() {
	for error in ["No trace, span, or execution with id abc", "No trace or span starts with abcd",
				  "There are no traces yet.", "abcd matches several traces (abcd1, abcd2…). Use more characters.",
				  "This run’s trace was deleted: traces are kept for 14 days."] {
		#expect(TraceNotice.message(for: error) != nil)
	}
	#expect(TraceNotice.message(for: "Plugboard didn’t answer in time.") == nil)
}
