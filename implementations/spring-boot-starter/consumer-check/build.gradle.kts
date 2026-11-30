plugins {
    java
}

val boot = providers.gradleProperty("boot").orNull
val starter = providers.gradleProperty("starter").orNull

repositories {
    exclusiveContent {
        forRepository { maven(url = uri("../build/repo")) }
        filter { includeModule("io.github.mt-empty", "ashurbanipal-spring-boot-starter") }
    }
    mavenCentral()
}

// A Java 17 host, so resolution rejects a starter that needs anything newer.
tasks.compileJava {
    options.release.set(17)
}

dependencies {
    if (boot != null) {
        implementation(platform("org.springframework.boot:spring-boot-dependencies:$boot"))
        implementation("org.springframework.boot:spring-boot-starter-web")
        implementation("org.springframework.boot:spring-boot-starter-jdbc")
    }
    if (starter != null) {
        implementation("io.github.mt-empty:ashurbanipal-spring-boot-starter:$starter")
    }
}

tasks.register("versions") {
    doLast {
        configurations.runtimeClasspath.get().resolvedConfiguration.resolvedArtifacts
            .map { "${it.moduleVersion.id.group}:${it.moduleVersion.id.name} ${it.moduleVersion.id.version}" }
            .sorted()
            .forEach(::println)
    }
}
