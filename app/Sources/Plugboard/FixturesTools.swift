import Foundation

/// Whole tool lists for the made-up setup, so a server's count, its safety review, and its list agree,
/// as they do when the daemon counts them. Real tool names; short descriptions.
extension Fixtures {
	struct DemoTool {
		enum Kind { case read, change, delete }
		let name: String
		let kind: Kind
		let description: String

		init(_ name: String, _ kind: Kind, _ description: String) {
			self.name = name
			self.kind = kind
			self.description = description
		}
	}

	/// GitHub's 51.
	static let githubTools: [DemoTool] = [
		DemoTool("list_pull_requests", .read, "List pull requests in a repository."),
		DemoTool("get_pull_request", .read, "Get details of a pull request."),
		DemoTool("list_commits", .read, "List commits on a branch."),
		DemoTool("search_issues", .read, "Search issues and pull requests."),
		DemoTool("create_issue", .change, "Open a new issue."),
		DemoTool("merge_pull_request", .delete, "Merge a pull request."),
		DemoTool("delete_file", .delete, "Delete a file from a repository."),
		DemoTool("get_commit", .read, "Get a commit and its changes."),
		DemoTool("get_file_contents", .read, "Read a file or a folder."),
		DemoTool("get_issue", .read, "Get details of an issue."),
		DemoTool("get_issue_comments", .read, "List the comments on an issue."),
		DemoTool("get_job_logs", .read, "Read the logs of a workflow job."),
		DemoTool("get_latest_release", .read, "Get the latest release."),
		DemoTool("get_me", .read, "Get the signed-in user."),
		DemoTool("get_pull_request_comments", .read, "List review comments on a pull request."),
		DemoTool("get_pull_request_diff", .read, "Get the diff of a pull request."),
		DemoTool("get_pull_request_files", .read, "List the files a pull request changes."),
		DemoTool("get_pull_request_reviews", .read, "List the reviews of a pull request."),
		DemoTool("get_pull_request_status", .read, "Get the checks of a pull request."),
		DemoTool("get_tag", .read, "Get a tag."),
		DemoTool("get_workflow_run", .read, "Get a workflow run."),
		DemoTool("list_branches", .read, "List branches in a repository."),
		DemoTool("list_code_scanning_alerts", .read, "List code scanning alerts."),
		DemoTool("list_issues", .read, "List issues in a repository."),
		DemoTool("list_notifications", .read, "List your notifications."),
		DemoTool("list_releases", .read, "List releases."),
		DemoTool("list_secret_scanning_alerts", .read, "List secret scanning alerts."),
		DemoTool("list_tags", .read, "List tags."),
		DemoTool("list_workflow_jobs", .read, "List the jobs of a workflow run."),
		DemoTool("list_workflow_runs", .read, "List runs of a workflow."),
		DemoTool("list_workflows", .read, "List workflows in a repository."),
		DemoTool("search_code", .read, "Search code."),
		DemoTool("search_pull_requests", .read, "Search pull requests."),
		DemoTool("search_repositories", .read, "Search repositories."),
		DemoTool("add_issue_comment", .change, "Comment on an issue."),
		DemoTool("add_sub_issue", .change, "Add a sub-issue."),
		DemoTool("cancel_workflow_run", .change, "Cancel a workflow run."),
		DemoTool("create_branch", .change, "Create a branch."),
		DemoTool("create_or_update_file", .change, "Write a file to a branch."),
		DemoTool("create_pull_request", .change, "Open a pull request."),
		DemoTool("create_repository", .change, "Create a repository."),
		DemoTool("dismiss_notification", .change, "Mark a notification as done."),
		DemoTool("fork_repository", .change, "Fork a repository."),
		DemoTool("push_files", .change, "Push files to a branch in one commit."),
		DemoTool("request_copilot_review", .change, "Ask Copilot for a review."),
		DemoTool("rerun_failed_jobs", .change, "Run the failed jobs again."),
		DemoTool("rerun_workflow_run", .change, "Run a workflow again."),
		DemoTool("submit_pending_pull_request_review", .change, "Submit your pending review."),
		DemoTool("update_issue", .change, "Change an issue."),
		DemoTool("update_pull_request", .change, "Change a pull request."),
		DemoTool("update_pull_request_branch", .change, "Bring a pull request’s branch up to date."),
	]

	/// Notion's 14.
	static let notionTools: [DemoTool] = [
		DemoTool("search", .read, "Search the workspace."),
		DemoTool("fetch", .read, "Read a page or a database."),
		DemoTool("get_comments", .read, "List the comments on a page."),
		DemoTool("get_self", .read, "Get the connection’s own user."),
		DemoTool("get_teams", .read, "List teamspaces."),
		DemoTool("get_users", .read, "List people in the workspace."),
		DemoTool("create_pages", .change, "Create pages."),
		DemoTool("create_database", .change, "Create a database."),
		DemoTool("create_comment", .change, "Comment on a page."),
		DemoTool("duplicate_page", .change, "Duplicate a page."),
		DemoTool("move_pages", .change, "Move pages."),
		DemoTool("update_page", .change, "Change a page."),
		DemoTool("update_database", .change, "Change a database."),
		DemoTool("update_data_source", .change, "Change a data source."),
	]

	/// A few of Render's.
	static let renderTools: [DemoTool] = [
		DemoTool("list_services", .read, "List services."),
		DemoTool("get_service", .read, "Get details of a service."),
		DemoTool("list_deploys", .read, "List deploys of a service."),
		DemoTool("list_logs", .read, "Search logs."),
		DemoTool("get_metrics", .read, "Get CPU, memory, and request metrics."),
		DemoTool("update_environment_variables", .change, "Change a service’s environment."),
	]

	/// The review as the daemon words it (daemon/src/policy/review.ts), counted from the list.
	static func reviewSummary(_ tools: [DemoTool], secrets: Int = 0) -> String {
		func count(_ kind: DemoTool.Kind) -> Int { tools.filter { $0.kind == kind }.count }
		let kinds = [(count(.read), "only read"), (count(.change), "change data"), (count(.delete), "can delete")].filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
		return "\(plural(tools.count, "tool")): \(kinds.joined(separator: ", ")).\(secrets > 0 ? " \(secrets) may reveal secrets." : "")"
	}
}
