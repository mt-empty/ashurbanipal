# Ashurbanipal Spring Boot starter

A read-only database browser for your Spring Boot app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Java 21+ and Spring Boot 4 with Spring MVC.

## Install

Gradle:

```kotlin
implementation("io.github.mt-empty:ashurbanipal-spring-boot-starter:0.16.0")
```

Maven:

```xml
<dependency>
  <groupId>io.github.mt-empty</groupId>
  <artifactId>ashurbanipal-spring-boot-starter</artifactId>
  <version>0.16.0</version>
</dependency>
```

Your app needs `spring-boot-starter-web`, a `DataSource` bean and a JDBC driver.

## Quick start

Add this to `application.yml`:

```yaml
ashurbanipal:
  enabled: true
```

Start your app and open `http://localhost:8080/__ashurbanipal`. The default backend is Postgres.

## Turn it on

`enabled` defaults to `false`. For example, read it from an environment variable:

```yaml
ashurbanipal:
  enabled: ${ASHURBANIPAL_ENABLED:false}
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth in front of it. With Spring Security:

```kotlin
http.authorizeHttpRequests {
    it.requestMatchers("/__ashurbanipal/**").hasRole("ADMIN")
}
```

If you changed `base-path`, match that path instead.

## MySQL, MariaDB, or SQLite

Set the backend on a source. `mysql` covers MariaDB too:

```yaml
ashurbanipal:
  enabled: true
  sources:
    - name: primary
      backend: mysql   # or sqlite
```

Add the driver yourself, for example `com.mysql:mysql-connector-j`, `org.mariadb.jdbc:mariadb-java-client`, or `org.xerial:sqlite-jdbc`.

## More than one database

List each source. The first one is the default. If your app has more than one `DataSource` bean, name the bean for each source:

```yaml
ashurbanipal:
  enabled: true
  sources:
    - name: orders
      data-source-bean: ordersDataSource
    - name: billing
      data-source-bean: billingDataSource
```

## Configuration

```yaml
ashurbanipal:
  enabled: true
  base-path: /__ashurbanipal   # optional
  allowed-hosts: [localhost]
  limits:                      # optional; these are the defaults
    default-page-size: 50
    max-page-size: 100
    query-timeout-secs: 5
```

The other options are `instance` and `siblings` (each sibling has `name`, `base-url`, `health-path` and `label`). The [configuration table](https://github.com/mt-empty/ashurbanipal#configuration) lists them all.

## See also

- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
