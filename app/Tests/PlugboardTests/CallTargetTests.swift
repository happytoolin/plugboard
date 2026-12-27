import Testing
@testable import Plugboard

@Test func callTargetsShowTheRepositoryAndChangeTogether() {
	#expect(Readable.callTarget(#"{"owner":"demo","repo":"store","pullNumber":42}"#) == "demo/store #42")
	#expect(Readable.callTarget(#"{"repository":"store","issue_number":3}"#) == "store #3")
	#expect(Readable.callTarget(#"{"owner":"demo"}"#) == nil)
	#expect(Readable.callTarget("{") == nil)
}
