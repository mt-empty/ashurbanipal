plugins {
    id("com.gradleup.nmcp.settings") version "1.6.2"
}

rootProject.name = "ashurbanipal-spring-boot-starter"

// Demo host app: proves the starter boots inside a host and serves as the conformance HTTP target.
// Never published.
include("demo")

// Publishes the "maven" publication through the Central Portal; `demo` has none, so nmcp skips it.
// Credentials are needed only by publish tasks.
nmcpSettings {
    centralPortal {
        // Plain System.getenv() rather than providers.environmentVariable():
        // the latter's ValueSourceProvider can't be serialized by Gradle
        // 9.7's settings-level GradleLifecycle isolation, which fails
        // `./gradlew build` outright (not just the publish task) with
        // "Failed to isolate 'GradleLifecycle' action: ... not supported
        // with the configuration cache."
        username = System.getenv("MAVEN_CENTRAL_USERNAME")
        password = System.getenv("MAVEN_CENTRAL_PASSWORD")
        // AUTOMATIC releases without a portal step; the only human gate is the GitHub Environment
        // approval in spring-boot-starter-publish.yml.
        publishingType = "AUTOMATIC"
    }
}
